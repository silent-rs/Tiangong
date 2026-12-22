use super::*;
fn root() -> PathBuf {
    std::env::var_os("LOCAL_BOT_TEST_VOICE")
        .map(PathBuf::from)
        .expect("set LOCAL_BOT_TEST_VOICE to the prepared voice directory")
}
fn wav(name: &str) -> Vec<f32> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../mvp_validation/assets")
        .join(format!("{name}.wav"));
    let mut f = hound::WavReader::open(path).unwrap();
    assert_eq!(f.spec().sample_rate, 16000);
    f.samples::<i16>()
        .map(|s| s.unwrap() as f32 / 32768.)
        .collect()
}
fn control() -> (Arc<Control>, tokio::sync::mpsc::Receiver<Value>) {
    let (tx, rx) = tokio::sync::mpsc::channel(32);
    (Arc::new(Control::new(tx, true)), rx)
}
#[test]
fn stale_audio_and_shutdown() {
    let (c, _rx) = control();
    let id = c.player.lock().unwrap().begin();
    assert!(c.enqueue(id, &[0.1; 480]));
    c.player.lock().unwrap().cancel();
    assert!(!c.enqueue(id, &[0.2]));
    assert!(!c.player.lock().unwrap().busy());
    c.stop.store(true, Ordering::Release);
    assert!(!c.enqueue(id + 1, &[0.3]));
}
#[tokio::test]
async fn protocol_and_lease() {
    let bot = Bot::default();
    assert_eq!(
        bot.handle(HANDSHAKE_OPERATION, json!({})).await.unwrap()["plugin_id"],
        "local-bot"
    );
    assert!(bot.handle("start", json!({})).await.is_err());
    let (ctrl, events) = control();
    let (replies, _rx) = mpsc::sync_channel(1);
    let flag = ctrl.clone();
    let thread = thread::spawn(move || {
        while flag.running() {
            thread::sleep(Duration::from_millis(5))
        }
    });
    *bot.0.lock().await = Some(Worker {
        owner: "demo".into(),
        ctrl: ctrl.clone(),
        events,
        replies,
        last: Instant::now() - Duration::from_secs(6),
        thread: Some(thread),
    });
    assert!(bot.handle("stop", json!({"owner":"other"})).await.is_err());
    let owner = json!({"owner":"demo"});
    assert!(
        bot.handle("select_input", json!({"owner":"other","device":"USB"}))
            .await
            .is_err()
    );
    ctrl.emit(json!({"kind":"transcript","rows":[["me","旧设备"]]}));
    ctrl.mic_muted.store(true, Ordering::Release);
    let switched = bot
        .handle("select_input", json!({"owner":"demo","device":"USB"}))
        .await
        .unwrap();
    assert_eq!(switched["revision"], 1);
    assert!(ctrl.mic_muted.load(Ordering::Acquire));
    let stale = bot.handle("poll", owner.clone()).await.unwrap();
    assert!(stale["rows"].is_null());
    assert_eq!(stale["audio"]["mic_online"], false);
    // 输出离线不能占住半双工轮次；恢复后无麦克风时文字仍能进入播报队列。
    assert!(bot.handle("begin_reply", owner.clone()).await.unwrap()["turn"].is_null());
    assert!(!ctrl.player.lock().unwrap().busy());
    bot.handle("controls", json!({"owner":"demo","retry_output":true}))
        .await
        .unwrap();
    assert!(ctrl.retry_output.swap(false, Ordering::AcqRel));
    ctrl.speaker_online.store(true, Ordering::Release);
    let reply = bot.handle("begin_reply", owner.clone()).await.unwrap();
    bot.handle(
        "reply",
        json!({"owner":"demo","turn":reply["turn"],"text":"文字回复"}),
    )
    .await
    .unwrap();
    let turn = reply["turn"].as_u64().unwrap();
    let next = json!({"owner":"demo", "turn":turn,"text":"第二段"});
    assert_eq!(
        bot.handle("reply", next.clone()).await.unwrap()["retry"],
        true
    );
    assert_eq!(_rx.try_recv().unwrap().text, "文字回复");
    bot.handle("reply", next).await.unwrap();
    assert_eq!(_rx.try_recv().unwrap().text, "第二段");
    let stale = json!({"owner":"demo", "turn":turn - 1,"cancel":true,"text":"旧片段"});
    bot.handle("begin_reply", stale.clone()).await.unwrap();
    assert_eq!(bot.handle("reply", stale).await.unwrap()["stale"], true);
    assert!(_rx.try_recv().is_err());
    assert!(ctrl.enqueue(turn, &[0.1; 480]));
    bot.handle(
        "controls",
        json!({"owner":"demo", "mic_muted":true,"speaker_muted":true}),
    )
    .await
    .unwrap();
    assert!(ctrl.mic_muted.load(Ordering::Acquire));
    assert!(!ctrl.enqueue(turn, &[0.1; 480]));
    assert!(bot.handle("begin_reply", owner.clone()).await.unwrap()["turn"].is_null());
    bot.handle(
        "controls",
        json!({"owner":"demo", "mic_muted":false,"speaker_muted":false}),
    )
    .await
    .unwrap();
    assert!(!ctrl.mic_muted.load(Ordering::Acquire));
    ctrl.reset.store(false, Ordering::Release);
    for i in 0..100 {
        ctrl.preview(i.to_string());
    }
    ctrl.input_level.store(42, Ordering::Release);
    ctrl.output_level.store(55, Ordering::Release);
    ctrl.emit(json!({"kind":"ready"}));
    let event = bot.handle("poll", owner).await.unwrap();
    assert_eq!(event["partial"], "99");
    assert_eq!(event["kind"], "ready");
    assert_eq!(event["audio"]["input"], 42);
    assert_eq!(event["audio"]["output"], 55);
    assert_eq!(ctrl.output_level.load(Ordering::Relaxed), 0);
    bot.0.lock().await.as_mut().unwrap().last = Instant::now() - Duration::from_secs(6);
    bot.reap_expired().await;
    assert!(!ctrl.running());
    assert!(bot.0.lock().await.is_none());
}
#[test]
#[ignore = "requires local models and fixtures"]
fn native_roundtrip() -> Result<()> {
    let root = root();
    let voice = tts::Voice::new(&root, false)?;
    let mut pipeline = Pipeline::new(&root, &json!({}), Some(&voice))?;
    let (ctrl, mut rx) = control();
    let mut audio = wav("dialog_single");
    audio.extend([0.; 16000]);
    let mut count = 0;
    let mut transcripts = 0;
    let mut previews = Vec::new();
    let mut first_ms = None;
    for (i, block) in audio.as_chunks::<512>().0.iter().enumerate() {
        pipeline.feed(
            &ctrl,
            block,
            pipeline.origin + Duration::from_millis(i as u64 * 32),
            0,
        )?;
        if let Some(text) = ctrl.partial.lock().unwrap().take()
            && !text.is_empty()
            && previews.last() != Some(&text)
        {
            assert!(pipeline.vad.active());
            first_ms.get_or_insert(i * 32);
            previews.push(text);
        }
        while let Ok(e) = rx.try_recv() {
            if e["kind"] == "transcript" {
                let first = first_ms.take().expect("发言中应有临时转写");
                println!(
                    "first={first}ms final={}ms updates={}",
                    i * 32,
                    previews.len()
                );
                assert!(first < i * 32 && previews.len() >= 2);
                assert!(pipeline.stream.is_none());
                transcripts += 1;
                previews.clear();
            }
            if e["kind"] == "input" {
                count += 1;
                ctrl.player.lock().unwrap().cancel();
            }
        }
    }
    assert_eq!(count, 4);
    assert_eq!(transcripts, count);
    let text = pipeline.asr.text(&wav("s1_b"));
    assert!(text.contains("北京"));
    let mut pcm = vec![];
    voice.stream("你好，这是天工的语音测试。", |s| {
        pcm.extend_from_slice(s);
        true
    })?;
    println!("Piper samples {}", pcm.len());
    assert!(pcm.len() > 24000 && pcm.iter().any(|s| s.abs() > 0.01));
    Ok(())
}
#[test]
#[ignore = "requires local models and fixtures"]
fn native_endpoints() -> Result<()> {
    let mut model = speech::session(&root(), "turn.onnx")?;
    let full = speech::completion(&mut model, &wav("full"))?;
    let half = speech::completion(&mut model, &wav("trunc"))?;
    println!("full={full} half={half}");
    assert!(full >= 0.8 && half <= 0.4);
    let mut vad = speech::Listener::new(&root())?;
    for ms in [128, 192, 600] {
        let mut x = wav("interrupt");
        x.truncate(ms * 16);
        x.extend([0.; 12000]);
        let mut events = vec![];
        for (i, block) in x.as_chunks::<512>().0.iter().enumerate() {
            let d = vad.feed(block, true)?;
            if d.start {
                events.push(("pause", (i + 1) * 32))
            }
            if d.interrupt {
                events.push(("cancel", (i + 1) * 32))
            }
            if d.resume {
                events.push(("resume", (i + 1) * 32))
            }
        }
        println!("{ms} {events:?}");
        assert!(events[0].1 <= 150);
        assert_eq!(events[1].0, if ms < 250 { "resume" } else { "cancel" });
        vad.reset();
    }
    Ok(())
}
#[test]
#[ignore = "requires local models and fixtures"]
fn native_speakers() -> Result<()> {
    let mut d = discussion::Diarizer::new(&root())?;
    let asr = speech::Asr::new(&root())?;
    for (i, letter) in ['a', 'b', 'c'].into_iter().enumerate() {
        let x: Vec<_> = (1..=3)
            .flat_map(|n| wav(&format!("s{n}_{letter}")))
            .collect();
        let end = (i + 1) as u64 * 10000;
        let rows = d.decode(&asr, &asr.text(&x), &x, end, |_| false)?.unwrap();
        println!("{rows:?} {:?}", d.people.counts(end));
        if i > 0 {
            assert_eq!(
                rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
                ["S1", "S2", "S3"]
            )
        }
    }
    let mut x = wav("s1_a");
    for (a, b) in x[5000..].iter_mut().zip(wav("s2_a")) {
        *a += b
    }
    assert!(d.regions(&x)?.iter().any(|r| r.2));
    Ok(())
}
#[test]
#[ignore = "requires local Tensa"]
fn native_tensa() -> Result<()> {
    let v = tts::Voice::new(&root(), true)?;
    let mut n = 0;
    v.stream("你好，我是天工。", |x| {
        n += x.len();
        true
    })?;
    println!("Tensa samples {n}");
    assert!(n > 12000);
    Ok(())
}

#[test]
fn meeting_policy() {
    let row = |t: &str| vec![("S2".into(), t.to_owned())];
    let mut m = discussion::Meeting::default();
    assert!(m.route(row("不该共享"), 0).is_none());
    assert!(
        m.route(row("天空你在吗"), 500)
            .is_some_and(|p| !p.contains("不该共享"))
    );
    assert!(m.route(row("大家怎么看"), 1000).is_none());
    assert!(!m.tick(2499));
    assert!(m.tick(2500));
    assert!(
        m.route(row("可以"), 4500)
            .is_some_and(|p| p.contains("大家怎么看") && !p.contains("可以"))
    );
    m.route(row("好不好吗"), 5000);
    assert!(!m.tick(6500));
    m.route(row("为什么"), 65000);
    assert!(m.tick(66500));
    m.deadline = Some(71000);
    m.tick(71000);
    assert!(!m.asking);
    assert!(m.route(row("可以"), 73000).is_none());
    assert!(m.route(row("小助手总结一下"), 74000).is_some());
}

#[test]
#[ignore = "requires local speech fixtures and models"]
fn native_echo() -> Result<()> {
    let far = wav("dialog_single");
    let near = wav("interrupt");
    for delay in [40, 120, 184] {
        let mut e = audio::Echo::new()?;
        let mut clean = vec![];
        let mut energy = 0.;
        let mut rest = 0.;
        for i in 0..900 {
            let mut r = [0.; 480];
            let mut m = [0.; 480];
            for j in 0..480 {
                let t = i * 160 + j / 3;
                r[j] = far[t];
                let delayed = |ms: usize| {
                    far.get(t.wrapping_sub(ms * 16))
                        .copied()
                        .unwrap_or_default()
                };
                m[j] = 0.4 * delayed(delay)
                    + 0.12 * delayed(delay + 13)
                    + 0.75 * near.get(t.wrapping_sub(96000)).copied().unwrap_or_default();
            }
            let out = e.process(&r, &m, delay as i32)?;
            if (100..500).contains(&i) {
                energy += m.iter().map(|v| v * v).sum::<f32>();
                rest += out.iter().map(|v| v * v).sum::<f32>();
            }
            clean.extend(out.iter().step_by(3).copied());
        }
        let erle = 10. * (energy / rest.max(1e-9)).log10();
        let mut vad = speech::Listener::new(&root())?;
        let mut events = vec![];
        for (i, x) in clean.as_chunks::<512>().0.iter().enumerate() {
            let d = vad.feed(x, true)?;
            if d.start || d.interrupt {
                events.push((i * 32, d.interrupt));
            }
        }
        println!("{delay}ms echo attenuation {erle}dB events {events:?}");
        assert!(erle > 10.);
        assert!(!events.iter().any(|(t, _)| *t < 5950));
        assert!(events.iter().any(|(t, c)| *t < 7500 && *c));
    }
    Ok(())
}

#[test]
fn discussion_timeline_is_separate_from_inference() {
    let (ctrl, mut rx) = control();
    let mut meeting = discussion::Meeting::default();
    let rows = vec![
        ("S1".into(), "仅本地内容".into()),
        ("S?".into(), "其他内容".into()),
    ];
    assert!(route_discussion(&ctrl, &mut meeting, rows, 100).is_none());
    let first = rx.try_recv().unwrap();
    assert_eq!(first["kind"], "transcript");
    assert_eq!(first["rows"][1][0], "S?");
    assert_eq!(first["addressed"], false);
    assert!(
        route_discussion(
            &ctrl,
            &mut meeting,
            vec![("重叠".into(), "天工请回答".into())],
            200
        )
        .is_none()
    );
    assert_eq!(rx.try_recv().unwrap()["rows"][0][1], "");
    let prompt = route_discussion(
        &ctrl,
        &mut meeting,
        vec![("S2".into(), "天工你好".into())],
        300,
    )
    .unwrap();
    assert!(prompt.contains("天工你好") && !prompt.contains("仅本地内容"));
    assert_eq!(rx.try_recv().unwrap()["addressed"], true);
}

#[test]
#[ignore = "requires local models and fixtures"]
fn native_live_preview_mute_and_discussion() -> Result<()> {
    let root = root();
    let mut pipeline = Pipeline::new(&root, &json!({"discussion": true}), None)?;
    let (ctrl, mut rx) = control();
    ctrl.listen_only.store(true, Ordering::Release);
    let mut now = pipeline.origin;
    let mut utterance = wav("s1_b");
    let spoken_len = utterance.len();
    utterance.extend([0.; 22400]);
    for muted in [true, false] {
        let mut seen = false;
        for (i, block) in utterance.as_chunks::<512>().0.iter().enumerate() {
            now += Duration::from_millis(32);
            pipeline.feed(&ctrl, block, now, 0)?;
            if !seen
                && ctrl
                    .partial
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|s| !s.is_empty())
            {
                assert!((i + 1) * 512 < spoken_len);
                seen = true;
                if muted {
                    ctrl.mic_muted.store(true, Ordering::Release);
                    pipeline.feed(&ctrl, &[0.; 512], now, 0)?;
                    ctrl.mic_muted.store(false, Ordering::Release);
                    assert!(pipeline.stream.is_none());
                    break;
                }
            }
        }
        assert!(seen);
        assert_eq!(ctrl.partial.lock().unwrap().as_deref(), Some(""));
        let mut finals = 0;
        while let Ok(event) = rx.try_recv() {
            assert_ne!(event["kind"], "input");
            if event["kind"] == "transcript" {
                assert!(event["rows"].to_string().contains("北京"));
                finals += 1;
            }
        }
        assert_eq!(finals, usize::from(!muted));
    }
    Ok(())
}

#[test]
#[ignore = "requires local Piper model"]
fn native_stream_before_end() -> Result<()> {
    let voice = tts::Voice::new(&root(), false)?;
    let (ctrl, _notices) = control();
    let turn = ctrl.player.lock().unwrap().begin();
    let (tx, rx) = mpsc::sync_channel(4);
    let worker = ctrl.clone();
    let handle = thread::spawn(move || synth(worker, voice, rx));
    let start = Instant::now();
    tx.send(Reply {
        turn,
        text: "你好，欢迎回来。".into(),
    })
    .unwrap();
    let first = loop {
        let p = ctrl.player.lock().unwrap();
        if p.pcm.iter().any(|sample| sample.abs() > 0.01) {
            assert!(p.pending, "结束标记前应仍可接收后续正文");
            break p.pcm.len();
        }
        drop(p);
        assert!(start.elapsed() < Duration::from_secs(10), "首段未产生音频");
        thread::sleep(Duration::from_millis(10));
    };
    println!("Piper before EOF: {first} samples in {:?}", start.elapsed());
    tx.send(Reply {
        turn,
        text: "这是第二段回答。".into(),
    })
    .unwrap();
    tx.send(Reply {
        turn,
        text: String::new(),
    })
    .unwrap();
    drop(tx);
    handle.join().unwrap();
    let p = ctrl.player.lock().unwrap();
    assert!(p.pcm.len() > first);
    assert!(!p.pending);
    assert_eq!(p.recent, "你好，欢迎回来。这是第二段回答。");
    Ok(())
}
