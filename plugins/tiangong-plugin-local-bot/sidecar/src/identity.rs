//! Only confirmed, call-local CAM++ centers reach this module. No PCM, transcript or credentials in IPC.
use anyhow::{Context, Result, ensure};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path};
use zeroize::{Zeroize, Zeroizing};

#[derive(Serialize, Deserialize)]
struct Person {
    id: String,
    name: String,
    mine: bool,
    center: Vec<f32>,
}
impl Drop for Person {
    fn drop(&mut self) {
        self.center.zeroize();
        self.name.zeroize();
    }
}
#[derive(Default, Serialize, Deserialize)]
pub struct Book(Vec<Person>);
fn valid(v: &[f32]) -> bool {
    (1..=1024).contains(&v.len()) && (crate::discussion::cosine(v, v) - 1.).abs() < 0.01
}
impl Book {
    fn labels(&self) -> Value {
        Value::Array(
            self.0
                .iter()
                .map(|p| json!({"id":p.id,"name":p.name,"mine":p.mine}))
                .collect(),
        )
    }
    fn identify(&self, v: &[f32]) -> Option<&Person> {
        if !valid(v) {
            return None;
        }
        let mut ranked: Vec<_> = self
            .0
            .iter()
            .filter(|p| p.center.len() == v.len())
            .map(|p| (crate::discussion::cosine(v, &p.center), p))
            .collect();
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
        let &(score, p) = ranked.first()?;
        (score >= 0.75 && ranked.get(1).is_none_or(|r| score - r.0 >= 0.10)).then_some(p)
    }
    fn remember(&mut self, args: &Value, v: &[f32]) -> Result<Value> {
        let mine = args["mine"] == true;
        ensure!(
            args["confirmed"] == true && (mine || args["consent"] == true) && valid(v),
            "请确认发言人同意"
        );
        let name = args["name"].as_str().unwrap_or_default().trim();
        let name = if mine && name.is_empty() { "我" } else { name };
        ensure!(
            !name.is_empty()
                && name.chars().count() <= 20
                && !name.contains(char::is_control)
                && (mine || name != "我"),
            "请填写称呼"
        );
        if self.0.len() >= 128
            || self.0.iter().any(|p| {
                (mine && p.mine)
                    || p.name == name
                    || (p.center.len() == v.len()
                        && crate::discussion::cosine(v, &p.center) >= 0.70)
            })
        {
            return Ok(json!({"conflict":true}));
        }
        self.0.push(Person {
            id: scru128::new().to_string(),
            name: name.into(),
            mine,
            center: v.to_vec(),
        });
        Ok(json!({"remembered":true,"name":name,"mine":mine}))
    }
    fn forget(&mut self, args: &Value) -> Result<()> {
        ensure!(args["confirmed"] == true, "请确认忘记");
        let i = self
            .0
            .iter()
            .position(|p| args["id"] == p.id)
            .context("未找到称呼")?;
        self.0.remove(i);
        Ok(())
    }
}
#[derive(Default)]
pub struct Call {
    book: Book,
    unavailable: bool,
    samples: BTreeMap<String, Zeroizing<Vec<f32>>>,
    // Never bind one saved person to multiple live clusters. Never adapt a saved center implicitly.
    matched: BTreeMap<String, String>,
}
impl Call {
    pub fn unavailable(&mut self) {
        self.unavailable = true;
    }
    #[cfg(target_os = "macos")]
    pub fn scope_label(&self) -> &'static str {
        if self.unavailable {
            "本人识别不可用 · 语音暂停"
        } else if self.owner_only() {
            "非会议 · 仅接受本人声音"
        } else {
            "未启用本人识别 · 仅过滤噪声"
        }
    }
    pub fn owner_only(&self) -> bool {
        self.unavailable || self.book.0.iter().any(|person| person.mine)
    }
    pub fn is_owner(&self, sample: &[f32]) -> bool {
        !self.unavailable && self.book.identify(sample).is_some_and(|person| person.mine)
    }
    // 只在持久化成功后更新当前通话，不将临时改名或首个说话人当作本人授权。
    pub fn saved(&mut self, args: &Value, sample: &[f32]) -> Result<()> {
        ensure!(
            self.book.remember(args, sample)?["remembered"] == true,
            "本次声音档案未更新，请重新通话"
        );
        Ok(())
    }
    pub fn load(root: &Path) -> Result<Self> {
        Ok(Self {
            book: read(root, key)?,
            ..Self::default()
        })
    }
    pub fn observe(&mut self, id: &str, center: &[f32]) -> Option<String> {
        if !valid(center) || (self.samples.len() >= 128 && !self.samples.contains_key(id)) {
            return None;
        }
        self.samples
            .insert(id.into(), Zeroizing::new(center.to_vec()));
        let person = self.book.identify(center)?;
        if self
            .matched
            .iter()
            .any(|(speaker, known)| known == &person.id && speaker != id)
        {
            return None;
        }
        self.matched.insert(id.into(), person.id.clone());
        Some(person.name.clone())
    }
    pub fn sample(&self, args: &Value) -> Result<Zeroizing<Vec<f32>>> {
        let id = args["speaker"].as_str().context("没有发言人")?;
        self.samples.get(id).cloned().context("还没有稳定分声")
    }
}
const FILE: &str = "people.v1.enc";
fn random<const N: usize>() -> Result<[u8; N]> {
    let mut buf = [0; N];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| anyhow::anyhow!("系统随机源不可用"))?;
    Ok(buf)
}
type Secret = Zeroizing<Vec<u8>>;
#[cfg(target_os = "macos")]
fn key(root: &Path, create: bool) -> Result<Secret> {
    use security_framework::passwords::{get_generic_password, set_generic_password};
    use sha2::{Digest, Sha256};
    let service = "rs.silent.tiangong.local-bot.people.v1";
    let account: String = Sha256::digest(root.canonicalize()?.as_os_str().as_encoded_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    match get_generic_password(service, &account) {
        Ok(bytes) => Ok(Zeroizing::new(bytes)),
        Err(e) if create && e.code() == -25300 => {
            let secret = Zeroizing::new(random::<32>()?.to_vec());
            set_generic_password(service, &account, &secret)?;
            Ok(secret)
        }
        Err(_) => anyhow::bail!("钥匙串不可用"),
    }
}
#[cfg(not(target_os = "macos"))]
fn key(_: &Path, _: bool) -> Result<Secret> {
    anyhow::bail!("此平台未启用安全存储")
}
fn cipher(secret: &[u8]) -> Result<aead::LessSafeKey> {
    Ok(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, secret)
            .map_err(|_| anyhow::anyhow!("无效的本机密钥"))?,
    ))
}
fn aad() -> aead::Aad<&'static str> {
    aead::Aad::from(
        crate::models::FILES
            .iter()
            .find(|a| a.0 == "speaker.onnx")
            .expect("speaker catalog")
            .2,
    )
}
fn read(root: &Path, get: fn(&Path, bool) -> Result<Secret>) -> Result<Book> {
    let path = root.join(FILE);
    ensure!(!root.is_symlink() && !path.is_symlink(), "无效的声纹目录");
    if !path.try_exists()? {
        return Ok(Book::default());
    }
    let meta = path.metadata()?;
    ensure!(
        meta.is_file() && (28..=4_194_304).contains(&meta.len()),
        "声纹文件无效"
    );
    let mut data = Zeroizing::new(fs::read(path)?);
    let (nonce, body) = data.split_at_mut_checked(12).context("声纹文件过短")?;
    let nonce = aead::Nonce::try_assume_unique_for_key(nonce)
        .map_err(|_| anyhow::anyhow!("声纹格式错误"))?;
    let secret = get(root, false)?;
    let raw = cipher(&secret)?
        .open_in_place(nonce, aad(), body)
        .map_err(|_| anyhow::anyhow!("声纹档案或模型版本不匹配"))?;
    let book: Book = serde_json::from_slice(raw)?;
    ensure!(
        book.0.len() <= 128 && book.0.iter().all(|p| valid(&p.center)),
        "无效的声纹数据"
    );
    Ok(book)
}
fn update(
    root: &Path,
    args: &Value,
    sample: Option<&[f32]>,
    get: fn(&Path, bool) -> Result<Secret>,
) -> Result<Value> {
    ensure!(
        !root.is_symlink() && args["confirmed"] == true,
        "未确认操作"
    );
    let lease = root.join("people.lock");
    ensure!(!lease.is_symlink(), "存储目录无效");
    let guard = fs::File::options().create(true).append(true).open(lease)?;
    guard.try_lock().context("其他实例正在更新")?;
    let mut book = read(root, get)?;
    let result = if let Some(v) = sample {
        let result = book.remember(args, v)?;
        if result["conflict"] == true {
            return Ok(result);
        }
        result
    } else {
        book.forget(args)?;
        json!({"people":book.labels()})
    };
    let path = root.join(FILE);
    if book.0.is_empty() {
        fs::remove_file(path)?;
        return Ok(result);
    }
    let secret = get(root, !path.try_exists()?)?;
    let nonce = random::<12>()?;
    let mut body = Zeroizing::new(serde_json::to_vec(&book)?);
    cipher(&secret)?
        .seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce), aad(), &mut *body)
        .map_err(|_| anyhow::anyhow!("未能加密声纹"))?;
    let mut data = nonce.to_vec();
    data.extend_from_slice(&body);
    tiangong_core::session::atomic_replace_file(&path, &data)?;
    Ok(result)
}
pub fn manage(root: &Path, args: &Value, sample: Option<&[f32]>) -> Result<Value> {
    match args["action"].as_str() {
        Some("list") => Ok(json!({"people":read(root,key)?.labels()})),
        Some("forget") if sample.is_none() => update(root, args, None, key),
        Some("remember") if sample.is_some() => update(root, args, sample, key),
        _ => anyhow::bail!("无效操作"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn test_key(_: &Path, _: bool) -> Result<Secret> {
        Ok(Zeroizing::new(vec![42; 32]))
    }
    #[test]
    fn only_confirmed_opt_in_is_persisted_and_can_be_forgotten() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        let mut call = Call::default();
        let a = json!({"name":"甲乙测试","speaker":"S1","confirmed":true,"consent":true});
        assert!(call.sample(&a).is_err());
        call.observe("S1", &[1., 0.]);
        let sample = call.sample(&a)?;
        assert!(
            update(
                path,
                &json!({"name":"甲乙测试","confirmed":true}),
                Some(&sample),
                test_key
            )
            .is_err()
        );
        assert!(!path.join(FILE).exists());
        update(path, &a, Some(&sample), test_key)?;
        let bytes = fs::read(path.join(FILE))?;
        assert!(!String::from_utf8_lossy(&bytes).contains("甲乙测试"));
        let book = read(path, test_key)?;
        assert!(book.labels()[0].get("center").is_none());
        assert!(read(path, |_, _| anyhow::bail!("locked")).is_err());
        assert!(update(path, &a, Some(&sample), |_, _| anyhow::bail!("locked")).is_err());
        assert_eq!(fs::read(path.join(FILE))?, bytes);
        let damaged = &bytes[..bytes.len() / 2];
        fs::write(path.join(FILE), damaged)?;
        assert!(read(path, test_key).is_err());
        assert!(update(path, &a, Some(&sample), test_key).is_err());
        assert_eq!(fs::read(path.join(FILE))?, damaged);
        fs::write(path.join(FILE), &bytes)?;
        let mut fresh = Call {
            book,
            ..Call::default()
        };
        assert_eq!(fresh.observe("S3", &[1., 0.]).as_deref(), Some("甲乙测试"));
        assert_eq!(fresh.observe("S2", &[1., 0.]), None);
        let forget = json!({"confirmed":true,"id":fresh.book.labels()[0]["id"]});
        update(path, &forget, None, test_key)?;
        assert!(read(path, test_key)?.0.is_empty());
        Ok(())
    }
    #[test]
    fn owner_filter_uses_consent_not_labels_or_first_speaker() -> Result<()> {
        let mut call = Call::default();
        call.observe("S1", &[0., 1.]);
        assert!(!call.owner_only());
        assert!(call.saved(&json!({"mine":true}), &[0., 1.]).is_err());
        call.saved(&json!({"confirmed":true,"mine":true}), &[1., 0.])?;
        assert!(call.owner_only() && call.is_owner(&[1., 0.]));
        assert!(!call.is_owner(&[0., 1.]));
        assert!(!call.is_owner(&[0.70710677, 0.70710677]));
        call.unavailable();
        assert!(call.owner_only() && !call.is_owner(&[1., 0.]));
        Ok(())
    }
    #[test]
    fn one_owner_no_ambiguous_match_or_implicit_replacement() -> Result<()> {
        let mut book = Book::default();
        let me = json!({"confirmed":true,"mine":true});
        book.remember(&me, &[1., 0.])?;
        assert_eq!(book.remember(&me, &[0., 1.])?["conflict"], true);
        book.remember(
            &json!({"confirmed":true,"name":"乙","consent":true}),
            &[0.5, 0.8660254],
        )?;
        assert!(book.identify(&[0.8660254, 0.5]).is_none());
        assert!(book.identify(&[1.]).is_none());
        assert!(book.identify(&[f32::NAN, 0.]).is_none());
        assert_eq!(book.identify(&[1., 0.]).unwrap().name, "我");
        Ok(())
    }
    #[test]
    #[ignore = "local Qwen + CAM++ synthetic WAVs, disposable encrypted book, no Keychain or devices"]
    fn native_reordered_people() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = std::path::PathBuf::from(std::env::var_os("LOCAL_BOT_TEST_VOICE").unwrap());
        let wav = std::path::PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").unwrap());
        let asr = crate::speech::Asr::new(&root)?;
        for phase in 0..2 {
            let mut d = crate::discussion::Diarizer::new(&root)?;
            let mut call = Call {
                book: read(dir.path(), test_key)?,
                ..Call::default()
            };
            let mut found = [false; 2];
            let mut at = 0;
            let order = if phase == 0 { [0, 1] } else { [1, 0] };
            for n in 0..4 {
                for voice in order {
                    let index = n + phase * 4;
                    let mut reader =
                        hound::WavReader::open(wav.join(format!("{voice}-{index}.wav")))?;
                    let x = reader
                        .samples::<i16>()
                        .map(|v| v.unwrap() as f32 / 32768.)
                        .collect::<Vec<_>>();
                    at += 4500;
                    for (id, _) in d.decode(&asr, &x, at, |_| false)?.unwrap() {
                        let Some(v) = d.people.confirmed(&id) else {
                            continue;
                        };
                        let name = call.observe(&id, v);
                        let expected = ["本人样例", "访客样例"][voice];
                        if phase == 0 && !found[voice] {
                            let args = json!({"speaker":id,"mine":voice==0,"consent":true,"name":expected,"confirmed":true});
                            assert_eq!(
                                update(dir.path(), &args, Some(&call.sample(&args)?), test_key)?["remembered"],
                                true
                            );
                            found[voice] = true;
                        } else if phase == 1
                            && let Some(name) = name
                        {
                            assert_eq!(name, expected);
                            found[voice] = true;
                        }
                    }
                }
            }
            println!("round {phase}: matched or saved {found:?}");
            assert_eq!(found, [true, true]);
        }
        Ok(())
    }
}
