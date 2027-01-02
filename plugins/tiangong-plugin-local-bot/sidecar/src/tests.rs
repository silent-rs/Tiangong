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
fn task_report_reaches_synth_with_result_and_end_marker() {
    let (ctrl, events) = control();
    let (replies, rx) = mpsc::sync_channel(4);
    let w = Worker {
        ctrl: ctrl.clone(),
        events,
        replies,
        owner: "demo".into(),
        last: Instant::now(),
        thread: None,
    };
    ctrl.input_online.store(true, Ordering::Release);
    ctrl.speaker_online.store(true, Ordering::Release);
    let mut scene = ctrl.scene.lock().unwrap();
    scene.begin(&json!({"tts":resources::TTS}));
    let report = "任务完成：图片统计完成：当前目录本层 0 个，含子目录共 55 个图片文件。";
    scene.queue_feedback(report);
    w.speak_notice(&mut scene, 2000, false);
    ctrl.speaker_muted.store(true, Ordering::Release);
    w.speak_notice(&mut scene, 2100, true);
    assert!(rx.try_recv().is_err());
    ctrl.speaker_muted.store(false, Ordering::Release);
    w.speak_notice(&mut scene, 2200, true);
    let body = rx.try_recv().unwrap();
    let end = rx.try_recv().unwrap();
    assert_eq!(body.text, report);
    assert_eq!(body.turn, end.turn);
    assert!(end.text.is_empty());
    ctrl.player.lock().unwrap().cancel();
    w.speak_notice(&mut scene, 3000, true);
    assert!(rx.try_recv().is_err());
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
    *bot.voice.lock().await = Some(Worker {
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
    ctrl.input_level.store(180, Ordering::Release);
    ctrl.emit(json!({"kind":"notice"}));
    let idle = bot.handle("poll", owner.clone()).await.unwrap();
    assert_eq!(idle["audio"]["input"], 0);
    assert_eq!(idle["audio"]["phase"], 0);
    ctrl.activity.store(1, Ordering::Release);
    ctrl.preview("99".into());
    ctrl.input_level.store(42, Ordering::Release);
    ctrl.output_level.store(55, Ordering::Release);
    ctrl.emit(json!({"kind":"ready"}));
    let event = bot.handle("poll", owner).await.unwrap();
    assert_eq!(event["partial"], "99");
    assert_eq!(event["kind"], "ready");
    assert_eq!(event["audio"]["input"], 42);
    assert_eq!(event["audio"]["output"], 55);
    assert_eq!(ctrl.output_level.load(Ordering::Relaxed), 0);
    bot.voice.lock().await.as_mut().unwrap().last = Instant::now() - Duration::from_secs(6);
    bot.reap_expired().await;
    assert!(!ctrl.running());
    assert!(bot.voice.lock().await.is_none());
}
#[test]
#[ignore = "requires local models and fixtures"]
fn native_roundtrip() -> Result<()> {
    let root = root();
    let mut voice = tts::Voice::load(&root)?;
    let mut pipeline = Pipeline::new(&root, &json!({}))?;
    let (ctrl, mut rx) = control();
    let mut audio = wav("dialog_single");
    audio.extend([0.; 16000]);
    let mut count = 0;
    let mut transcripts = 0;

    for (i, block) in audio.as_chunks::<512>().0.iter().enumerate() {
        pipeline.feed(
            &ctrl,
            block,
            pipeline.origin + Duration::from_millis(i as u64 * 32),
            0,
        )?;
        while let Ok(e) = rx.try_recv() {
            if e["kind"] == "transcript" {
                assert!(pipeline.stream.is_none());
                transcripts += 1;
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
    voice.feed(
        "你好，这是天工的语音测试。",
        &AtomicBool::new(false),
        |s| {
            pcm.extend_from_slice(s);
            true
        },
    )?;
    println!("Chotu-TTS samples {}", pcm.len());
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
    for ms in [128, 192, 600, 1400] {
        let mut x = wav("interrupt");
        x.truncate(ms * 16);
        x.extend([0.; 20000]);
        let mut events = vec![];
        for (i, block) in x.as_chunks::<512>().0.iter().enumerate() {
            let d = vad.feed(block, true)?;
            if d.start {
                events.push(("candidate", (i + 1) * 32))
            }
            if d.sustained {
                events.push(("cancel", (i + 1) * 32))
            }
            if d.audio.is_some() {
                events.push(("decode", (i + 1) * 32));
            }
            if d.discarded {
                events.push(("discard", (i + 1) * 32))
            }
        }
        println!("{ms} {events:?}");
        if ms == 600 {
            assert!(events.iter().any(|(kind, _)| *kind == "decode"));
        }
        if ms < 832 {
            assert!(!events.iter().any(|(kind, _)| *kind == "cancel"));
        } else {
            assert!(events.iter().any(|(kind, _)| *kind == "cancel"));
        }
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
        let rows = d.decode(&asr, &x, end, |_| false)?.unwrap();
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
fn follow_up_needs_a_confirmed_speaker_and_current_consent() {
    let row = |id: &str, text: &str| vec![(id.to_owned(), text.to_owned())];
    for (first, second, expected) in [
        ("me", "me", false),
        ("S?", "S?", false),
        ("S1", "S2", false),
        ("S1", "S1", true),
    ] {
        let mut m = discussion::Meeting::default();
        assert!(m.route(row(first, "天工你好"), 10).is_some());
        m.follow_until = 15010;
        assert_eq!(m.route(row(second, "为什么"), 100).is_some(), expected);
    }
    for reset in [true, false] {
        let mut m = discussion::Meeting::default();
        m.route(row("S1", "谁去呢"), 100);
        assert!(m.tick(1600));
        m.deadline = Some(5600);
        if reset {
            m.clear_turn();
        }
        assert!(
            m.route(row("S2", "可以"), if reset { 2000 } else { 5600 })
                .is_none()
        );
    }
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
            let out = e.process(&r, &m, delay as i32, false)?;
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
            if d.start || d.sustained {
                events.push((i * 32, d.sustained));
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
    let mut pipeline = Pipeline::new(&root, &json!({"discussion": true}))?;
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
            thread::sleep(Duration::from_millis(32));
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
#[ignore = "requires local Chotu-TTS model"]
fn native_stream_before_end() -> Result<()> {
    let dir = root();
    let (ctrl, _notices) = control();
    let turn = ctrl.player.lock().unwrap().begin();
    let (tx, rx) = mpsc::sync_channel(4);
    let worker = ctrl.clone();
    let handle = thread::spawn(move || synth(worker, tts::Voice::load(&dir).unwrap(), rx));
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
    println!(
        "Chotu-TTS before EOF: {first} samples in {:?}",
        start.elapsed()
    );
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

#[test]
fn native_narration_deduplicates_and_respects_backpressure_and_privacy() {
    let (ctrl, events) = control();
    ctrl.speaker_online.store(true, Ordering::Release);
    let (replies, rx) = mpsc::sync_channel(1);
    let w = Worker {
        ctrl: ctrl.clone(),
        events,
        replies,
        owner: "example".into(),
        last: Instant::now(),
        thread: None,
    };
    let opts = json!({"voice_owner":"example"});
    assert!(narration::Narrator::attach(&w, &json!({"voice_owner":"different"})).is_none());
    let mut n = narration::Narrator::attach(&w, &opts).unwrap();
    assert!(n.update("第一句。", false, false));
    assert!(rx.try_recv().is_err());
    assert!(n.update("第一句。第二句。", true, false));
    let first = rx.try_recv().unwrap();
    assert_eq!(first.text, "第一句。第二句。");
    assert!(!n.update("第一句。第二句。", true, false));
    assert!(rx.try_recv().unwrap().text.is_empty());
    let mut n = narration::Narrator::attach(&w, &opts).unwrap();
    assert!(!n.update("私人资料。", true, true));
    assert!(rx.try_recv().is_err());
    let mut n = narration::Narrator::attach(&w, &opts).unwrap();
    assert!(n.update(&"你好。".repeat(30), false, false));
    let id = rx.try_recv().unwrap().turn;
    assert!(!n.update("改写内容。", true, false));
    assert!(!ctrl.enqueue(id, &[1.0]));
    let mut n = narration::Narrator::attach(&w, &opts).unwrap();
    assert!(n.update("未完成", false, false));
    ctrl.player.lock().unwrap().cancel();
    assert!(!n.update("未完成。", true, false));
    assert!(rx.try_recv().is_err());
}

#[test]
#[ignore = "requires selected native pack under LOCAL_BOT_TEST_VOICE, no audio device"]
fn native_selected_engine() -> Result<()> {
    let mode = resources::TTS;
    let start = Instant::now();
    let mut voice = tts::Voice::load(&root())?;
    let load = start.elapsed();
    let start = Instant::now();
    let mut first = None;
    let mut samples = Vec::new();
    for text in [
        "你好，我是天工。",
        "项目资料已经整理好了。",
        "今天想先聊哪一件事？",
        "",
    ] {
        voice.feed(text, &AtomicBool::new(false), |chunk| {
            if !chunk.is_empty() {
                first.get_or_insert(start.elapsed());
            }
            samples.extend_from_slice(chunk);
            true
        })?;
    }
    ensure!(
        samples.iter().all(|x| x.is_finite()) && samples.iter().any(|x| x.abs() > 0.001),
        "音频为空或异常"
    );
    println!(
        "{mode}: load {load:?}, first {first:?}, total {:?}, audio {:.2}s",
        start.elapsed(),
        samples.len() as f32 / 48000.
    );
    Ok(())
}

#[test]
#[ignore = "requires TinyASR and a local 16 kHz mono speech fixture"]
fn native_fixed_asr_preview_and_final() -> Result<()> {
    let mut asr = speech::Asr::new(&root())?;
    let base = PathBuf::from(
        std::env::var_os("LOCAL_BOT_VARIATIONS").context("missing LOCAL_BOT_VARIATIONS")?,
    );
    let mut reader = hound::WavReader::open(base.join("0-6.wav"))?;
    let x = reader
        .samples::<i16>()
        .map(|v| v.map(|s| s as f32 / 32768.))
        .collect::<Result<Vec<_>, _>>()?;
    let mut turn = asr.stream();
    let started = Instant::now();
    let mut partial = None;
    for (i, _) in x.chunks(512).enumerate() {
        let end = ((i + 1) * 512).min(x.len());
        if let Some(text) = asr.preview(&mut turn, &x[..end])
            && !text.is_empty()
        {
            partial = Some(text);
            break;
        }
        thread::sleep(Duration::from_millis(32));
    }
    println!("preview {:?} at {:?}", partial, started.elapsed());
    ensure!(partial.is_some(), "没有收到预览");
    let t = Instant::now();
    let text = asr.text(&x);
    println!("final {text} at {:?}", t.elapsed());
    ensure!(
        text.contains("天工") && text.contains("看法"),
        "未正确识别点名或正文"
    );
    Ok(())
}
#[test]
#[ignore = "requires prepared ASR, speaker and segmentation packs; no physical devices"]
fn native_auto_discussion_replay() -> Result<()> {
    let fixture =
        PathBuf::from(std::env::var_os("LOCAL_BOT_VOICES").context("missing LOCAL_BOT_VOICES")?);
    let args = json!({"sense":true,"share_named":false,"commands":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (ctrl, mut rx) = control();
    ctrl.scene.lock().unwrap().begin(&args);
    let mut at = pipe.origin;
    let mut group = false;
    for file in ["raw/quant4-1.wav", "barge/interrupt.wav"]
        .into_iter()
        .cycle()
        .take(8)
    {
        let mut reader = hound::WavReader::open(fixture.join(file))?;
        let samples = reader.samples::<f32>().collect::<Result<Vec<_>, _>>()?;
        let resampler = sherpa_onnx::LinearResampler::create(48000, 16000).context("重采样失败")?;
        let mut input = resampler.resample(&samples, true);
        input.extend([0.; 25600]);
        for block in input.as_chunks::<512>().0 {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, block, at, 0)?;
        }
        let view = ctrl.scene.lock().unwrap().view();
        println!("{}: {} {:?}", file, view["label"], pipe.counts);
        group |= view["label"] == "讨论 · 旁听";
        while let Ok(event) = rx.try_recv() {
            if event["kind"] == "input" {
                ensure!(event["isolated"] == false && !group, "讨论旁听被提交");
            }
        }
    }
    ensure!(group, "未识别稳定交替发言");
    Ok(())
}

#[test]
#[ignore = "requires local ASR and 16 kHz mono discussion fixtures; no device or network"]
fn native_named_dialogue() -> Result<()> {
    let base = PathBuf::from(
        std::env::var_os("LOCAL_BOT_VARIATIONS").context("missing LOCAL_BOT_VARIATIONS")?,
    );
    let args = json!({"sense":true,"commands":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (ctrl, mut rx) = control();
    ctrl.scene.lock().unwrap().begin(&args);
    let mut at = pipe.origin;
    let mut hits = 0;
    for n in 0..12 {
        for voice in 0..2 {
            let mut reader = hound::WavReader::open(base.join(format!("{voice}-{n}.wav")))?;
            let mut input = vec![0.; 6400];
            input.extend(reader.samples::<i16>().map(|v| v.unwrap() as f32 / 32768.));
            input.extend([0.; 25600]);
            for block in input.as_chunks::<512>().0 {
                at += Duration::from_millis(32);
                pipe.feed(&ctrl, block, at, 0)?;
            }
            let mut calls = 0;
            while let Ok(event) = rx.try_recv() {
                if event["kind"] == "input" && (n > 0 || voice > 0) {
                    assert_eq!(event["isolated"], true, "public turn reached private route");
                }
                if event["kind"] == "input" && event["isolated"] == true {
                    assert!(
                        matches!(n, 6 | 7 | 8 | 11),
                        "ordinary turn triggered a request: {voice}-{n}"
                    );
                    assert!(event["text"].as_str().unwrap().starts_with("天工"));
                    calls += 1;
                }
            }
            assert!(calls <= 1);
            hits += calls;
        }
    }
    println!("named calls {hits}/8; counts {:?}", pipe.counts);
    assert_eq!(pipe.counts, (2, 2, 0));
    assert!(ctrl.scene.lock().unwrap().group());
    assert_eq!(hits, 8);
    Ok(())
}

#[test]
#[ignore = "requires local speech models; synthetic noise only, no device or network"]
fn native_ambient_does_not_create_overlap() -> Result<()> {
    let args = json!({"sense":true,"commands":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (ctrl, mut rx) = control();
    ctrl.scene.lock().unwrap().begin(&args);
    let scene = ctrl.scene.lock().unwrap().view();
    let mut at = pipe.origin;
    let mut seed = 7u32;
    for kind in 0..4 {
        let mut samples = vec![0f32; 16000 * 5];
        for (i, x) in samples.iter_mut().enumerate().take(16000 * 3) {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let noise = seed as f32 / u32::MAX as f32 - 0.5;
            *x = match kind {
                0 => 0.,
                1 => 0.02 * noise,
                2 => {
                    0.025 * (std::f32::consts::TAU * 100. * i as f32 / 16000.).sin() + 0.01 * noise
                }
                _ => {
                    if i % 4500 < 160 {
                        0.18 * noise
                    } else {
                        0.
                    }
                }
            };
        }
        if kind == 0 {
            assert!(
                pipe.diarizer
                    .as_mut()
                    .unwrap()
                    .regions(&samples)?
                    .is_empty()
            );
        }
        for block in samples.as_chunks::<512>().0 {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, block, at, 0)?;
        }
        pipe.route(&ctrl, vec![("S?".into(), " …… ".into())], 0, None)?;
        let after = ctrl.scene.lock().unwrap().view();
        assert_eq!(after["epoch"], scene["epoch"]);
        assert_eq!(after["label"], scene["label"]);
        while let Ok(event) = rx.try_recv() {
            assert!(
                !matches!(
                    event["kind"].as_str(),
                    Some("input" | "transcript" | "barge" | "command")
                ),
                "noise case {kind}"
            );
        }
    }
    pipe.route(&ctrl, vec![("重叠".into(), String::new())], 0, None)?;
    assert!(ctrl.scene.lock().unwrap().public());
    Ok(())
}

#[test]
#[ignore = "uses existing local VAD and speech fixture, no device or network"]
fn native_playback_noise_and_real_barge() -> Result<()> {
    let path =
        PathBuf::from(std::env::var_os("LOCAL_BOT_VOICES").unwrap()).join("barge/interrupt.wav");
    let mut reader = hound::WavReader::open(path)?;
    let speech = reader.samples::<f32>().collect::<Result<Vec<_>, _>>()?;
    let speech = sherpa_onnx::LinearResampler::create(48000, 16000)
        .unwrap()
        .resample(&speech, true);
    let args = json!({"commands":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (mut ctrl, mut rx) = control();
    allow_replay(&mut ctrl);
    ctrl.scene.lock().unwrap().begin(&args);
    ctrl.speaker_online.store(true, Ordering::Release);
    let mut at = pipe.origin;
    // 空闲时触发真实 Silero 的低电平背景语音和短促突发也不能冒充输入。
    let peak = speech.iter().map(|v| v.abs()).fold(0f32, f32::max);
    let faint: Vec<_> = speech.iter().map(|x| x * 0.019 / peak).collect();
    let mut probed = false;
    for clip in [&faint[..], &speech[..3200]] {
        for block in clip
            .as_chunks::<512>()
            .0
            .iter()
            .chain(std::iter::repeat_n(&[0.; 512], 48))
        {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, block, at, 0)?;
            probed |= pipe.vad.active();
            assert_eq!(ctrl.activity.load(Ordering::Acquire), 0, "空闲未核实的候选");
            assert!(
                ctrl.partial
                    .lock()
                    .unwrap()
                    .as_deref()
                    .unwrap_or_default()
                    .is_empty()
            );
            assert!(ctrl.accepted.lock().unwrap().is_none());
        }
    }
    assert!(probed);
    assert!(rx.try_recv().is_err());
    // 播报启动前已有一段短声触发 VAD，不能等启动后把旧候选当作新输入。
    for block in speech[..3200].as_chunks::<512>().0 {
        at += Duration::from_millis(32);
        pipe.feed(&ctrl, block, at, 0)?;
    }
    assert!(pipe.vad.active(), "应先触发候选");
    let turn = ctrl.player.lock().unwrap().begin();
    for _ in 0..45 {
        at += Duration::from_millis(32);
        pipe.feed(&ctrl, &[0.; 512], at, 0)?;
    }
    // 首段合成等待时、实际播放中，低电平但带音节的背景声都不应抢占。
    for playing in [false, true] {
        if playing {
            assert!(ctrl.enqueue(turn, &vec![0.123; 48000 * 20]));
        }
        for block in faint
            .as_chunks::<512>()
            .0
            .iter()
            .chain(std::iter::repeat_n(&[0.; 512], 45))
        {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, block, at, 0)?;
            assert_eq!(
                ctrl.player.lock().unwrap().turn,
                turn,
                "轻微背景声不应取消播报，playing={playing}"
            );
        }
    }
    let mut seed = 5u32;
    let mut noise = vec![0f32; 16000 * 8];
    for (i, x) in noise.iter_mut().enumerate() {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let n = seed as f32 / u32::MAX as f32 - 0.5;
        *x = match i / 16000 {
            0 => 0.,
            1 => n * 0.12,
            2 => 0.025 * (std::f32::consts::TAU * 140. * i as f32 / 16000.).sin(),
            3 | 4 => {
                if i % 2500 < 120 {
                    n * 0.35
                } else {
                    0.
                }
            }
            // 强制覆盖真正触发 VAD、但不应停播的短暂候选。
            5 => {
                speech.get(i - 80000).copied().unwrap_or_default() * if i < 83200 { 1. } else { 0. }
            }
            _ => 0.,
        };
    }
    let mut candidate = false;
    for block in noise.as_chunks::<512>().0 {
        at += Duration::from_millis(32);
        pipe.feed(&ctrl, block, at, 0)?;
        candidate |= pipe.vad.active();
        let mut player = ctrl.player.lock().unwrap();
        assert_eq!(player.turn, turn);
        for _ in 0..1536 {
            assert_eq!(player.next(), Some(0.123));
        }
    }
    assert!(candidate, "回放没有覆盖 VAD 候选");
    while let Ok(ev) = rx.try_recv() {
        assert!(!matches!(
            ev["kind"].as_str(),
            Some("barge" | "input" | "transcript")
        ));
    }
    // 私人对话：确认讲话立即暂停，不能凭时长取消；「等一下，帮我把会议改到下午五点」无需唤醒词。
    let mut paused = None;
    for (i, block) in speech.as_chunks::<512>().0.iter().enumerate() {
        at += Duration::from_millis(32);
        pipe.feed(&ctrl, block, at, 0)?;
        let mut p = ctrl.player.lock().unwrap();
        assert_eq!(p.turn, turn);
        if p.held {
            paused.get_or_insert((i + 1) * 32);
            assert!(pipe.vad.active());
            assert_frozen(&mut p);
        }
    }
    println!("语音定稿前暂停: {paused:?} ms");
    assert!(paused.is_some_and(|ms| (832..=1500).contains(&ms)));
    for _ in 0..50 {
        at += Duration::from_millis(32);
        pipe.feed(&ctrl, &[0.; 512], at, 0)?;
    }
    let mut actions = Vec::new();
    while let Ok(event) = rx.try_recv() {
        if matches!(event["kind"].as_str(), Some("input" | "barge" | "command")) {
            actions.push(event["kind"].clone());
        }
    }
    assert_eq!(actions, vec![json!("input")]);
    // 公开场景保持原持续发言让出话权的时限。
    ctrl.scene.lock().unwrap().control("group", 1)?;
    let turn = ctrl.player.lock().unwrap().begin();
    assert!(ctrl.enqueue(turn, &vec![0.123; 48000 * 5]));
    let mut interrupted = false;
    for (i, block) in speech.as_chunks::<512>().0.iter().enumerate() {
        at += Duration::from_millis(32);
        pipe.feed(&ctrl, block, at, 0)?;
        let player = ctrl.player.lock().unwrap();
        if player.turn != turn {
            assert!(player.pcm.is_empty());
            println!("持续语音打断: {} ms", (i + 1) * 32);
            assert!((i + 1) * 32 <= 1500);
            interrupted = true;
            break;
        }
    }
    assert!(interrupted);
    Ok(())
}

#[test]
#[ignore = "offline CAM++ and ASR, two synthetic speakers; no devices, keychain or network"]
fn native_owner_gate() -> Result<()> {
    let base = PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").unwrap());
    let clip = |speaker: usize, i: usize| -> Result<Vec<f32>> {
        let mut file = hound::WavReader::open(base.join(format!("{speaker}-{i}.wav")))?;
        assert_eq!(file.spec().sample_rate, 16000);
        Ok(file
            .samples::<i16>()
            .map(|x| x.unwrap() as f32 / 32768.)
            .collect())
    };
    let args = json!({"commands":true,"sense":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (mut ctrl, mut events) = control();
    allow_replay(&mut ctrl);
    ctrl.scene.lock().unwrap().begin(&args);
    let d = pipe.diarizer.as_mut().unwrap();
    for i in 0..4 {
        d.decode(&pipe.asr, &clip(0, i)?, 5000 * (i as u64 + 1), |_| false)?;
    }
    let center = d.people.confirmed("S1").context("未形成稳定样本")?;
    ctrl.identity
        .lock()
        .unwrap()
        .saved(&json!({"mine":true,"confirmed":true}), center)?;
    ctrl.speaker_online.store(true, Ordering::Release);
    let mut at = pipe.origin;
    let mut holds = vec![];
    let mut replay = |who, n| -> Result<Vec<Value>> {
        let mut audio = vec![0.; 6400];
        audio.extend(clip(who, n)?);
        audio.extend([0.; 25600]);
        let mut frozen = false;
        for (i, block) in audio.as_chunks::<512>().0.iter().enumerate() {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, block, at, 0)?;
            let mut p = ctrl.player.lock().unwrap();
            if p.held {
                assert_eq!(who, 0, "访客触发暂停");
                assert_frozen(&mut p);
                if !frozen && pipe.vad.active() {
                    println!(
                        "本人样本 {n} 定稿前暂停（含400ms前导）: {} ms",
                        (i + 1) * 32
                    );
                    holds.push(n);
                    frozen = true;
                }
            }
        }
        assert!(!ctrl.player.lock().unwrap().held, "定稿后仍在暂停");
        let mut results = vec![];
        while let Ok(e) = events.try_recv() {
            results.push(e);
        }
        Ok(results)
    };
    // 「这个修改会影响多少人」：本人直接提问，不需要唤醒词。
    let question = replay(0, 2)?;
    assert_eq!(
        question.iter().filter(|ev| ev["kind"] == "input").count(),
        1
    );
    let accepted = ctrl.accepted.lock().unwrap().clone();
    let turn = accepted.as_ref().unwrap().0;
    assert!(ctrl.enqueue(turn, &[0.1; 4800]));
    let actionable = |ev: &Value| {
        matches!(
            ev["kind"].as_str(),
            Some("input" | "barge" | "command" | "transcript")
        )
    };
    assert!(!replay(0, 3)?.iter().any(actionable));
    assert_eq!(*ctrl.accepted.lock().unwrap(), accepted);
    assert_eq!(ctrl.player.lock().unwrap().pcm.len(), 4800);
    for i in 4..8 {
        assert!(!replay(1, i)?.iter().any(actionable));
        assert_eq!(ctrl.player.lock().unwrap().turn, turn, "访客不能打断");
    }
    // 即使已核验本人，陈述或与同事交流也不应停播或进入私人对话。
    for i in [1, 3, 5, 9] {
        assert!(!replay(0, i)?.iter().any(actionable), "owner aside {i}");
        assert_eq!(ctrl.player.lock().unwrap().turn, turn);
        assert!(!ctrl.player.lock().unwrap().pcm.is_empty());
    }
    let owner = replay(0, 6)?;
    assert!(
        owner.iter().any(|e| e["kind"] == "input"),
        "本人应能正常插话"
    );
    assert!(ctrl.player.lock().unwrap().pcm.is_empty());
    ctrl.player.lock().unwrap().cancel();
    assert!(!replay(1, 6)?.iter().any(actionable), "空闲时也不接受访客");
    assert!(replay(0, 7)?.iter().any(|e| e["kind"] == "input"));
    ctrl.player.lock().unwrap().cancel();
    ctrl.scene.lock().unwrap().control("meeting", 1)?;
    assert!(
        replay(1, 6)?.iter().any(|e| e["kind"] == "transcript"),
        "会议应保留访客转写"
    );
    ctrl.scene.lock().unwrap().control("personal", 2)?;
    assert!(
        !replay(1, 7)?.iter().any(actionable),
        "退出会议后立即恢复本人过滤"
    );
    ctrl.identity.lock().unwrap().unavailable();
    assert!(
        !replay(0, 6)?.iter().any(actionable),
        "档案不可用时不能放行"
    );
    assert!(holds.contains(&6), "本人插话应在定稿前暂停: {holds:?}");
    assert!(
        holds.iter().any(|n| [1, 3, 5, 9].contains(n)),
        "未覆盖本人旁聊后恢复"
    );
    Ok(())
}
fn allow_replay(c: &mut Arc<Control>) {
    c.input_online.store(true, Ordering::Release);
    Arc::get_mut(c).unwrap().judge = Some(barge::Judge::Replay(|request, tx| {
        assert!(
            request.tools.is_empty() && request.messages.len() == 1 && request.session_id.is_none()
        );
        tx.send(true).unwrap();
    }));
}
fn assert_frozen(p: &mut Player) {
    let len = p.pcm.len();
    assert!(p.held && p.busy() && !p.interrupt.load(Ordering::Acquire));
    assert_eq!(p.next(), None);
    assert_eq!(p.pcm.len(), len);
    assert!(
        p.stall_reason(Instant::now() + Duration::from_secs(5), true)
            .is_none()
    );
}
#[test]
fn speech_pause_preserves_samples_and_never_restores_a_replaced_turn() {
    let (c, _events) = control();
    c.speaker_online.store(true, Ordering::Release);
    let t = c.player.lock().unwrap().begin();
    assert!(c.enqueue(t, &[0.1, 0.2, 0.3]));
    assert_eq!(c.player.lock().unwrap().next(), Some(0.1));
    let pause = SpeechHold::acquire(&c, t).unwrap();
    c.check_output(Instant::now() + Duration::from_secs(6));
    assert!(c.enqueue(t, &[0.4, 0.5]));
    c.player.lock().unwrap().finish_segment(t, false);
    assert_frozen(&mut c.player.lock().unwrap());
    drop(pause);
    for v in [0.2, 0.3, 0.4, 0.5] {
        assert_eq!(c.player.lock().unwrap().next(), Some(v));
    }
    let t = c.player.lock().unwrap().begin();
    let pause = SpeechHold::acquire(&c, t).unwrap();
    let next = c.player.lock().unwrap().begin();
    assert!(c.enqueue(next, &[0.6]));
    let current = SpeechHold::acquire(&c, next).unwrap();
    drop(pause);
    assert_frozen(&mut c.player.lock().unwrap());
    c.player.lock().unwrap().cancel();
    drop(current);
    assert!(!c.player.lock().unwrap().busy());
}
#[test]
#[ignore = "local TinyASR and synthetic 16 kHz mono PCM16 clips; no devices"]
fn native_backchannel_replay() -> Result<()> {
    let base = PathBuf::from(std::env::var_os("LOCAL_BOT_BARGE_CLIPS").unwrap());
    let args = json!({"commands":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (mut ctrl, mut rx) = control();
    allow_replay(&mut ctrl);
    ctrl.scene.lock().unwrap().begin(&args);
    ctrl.speaker_online.store(true, Ordering::Release);
    let mut at = pipe.origin;
    let mut mismatches = vec![];
    // Tingting 170 wpm: 嗯嗯、对对对、哦哦哦、好的好的、嗯嗯嗯嗯、啊啊、
    // 嗯等一下先别说了、不对重新算一下、等一下、请把时间改到明天下午、对对不对刚才说错了。
    for i in 0..11 {
        let mut wav = hound::WavReader::open(base.join(format!("{i}.wav")))?;
        let mut audio = vec![0.; 6400];
        audio.extend(wav.samples::<i16>().map(|v| v.unwrap() as f32 / 32768.));
        audio.extend([0.; 25600]);
        let turn = ctrl.player.lock().unwrap().begin();
        assert!(ctrl.enqueue(turn, &vec![0.123; 48000 * 6]));
        let mut stopped = None;
        let start = Instant::now();
        for (j, frame) in audio.as_chunks::<512>().0.iter().enumerate() {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, frame, at, 0)?;
            let mut p = ctrl.player.lock().unwrap();
            if p.turn != turn {
                stopped.get_or_insert(((j + 1) * 32, start.elapsed().as_millis()));
            } else if p.held {
                assert_frozen(&mut p);
            } else {
                assert!((0..1536).all(|_| p.next() == Some(0.123)));
            }
        }
        let mut actions = vec![];
        while let Ok(ev) = rx.try_recv() {
            if matches!(
                ev["kind"].as_str(),
                Some("barge" | "command" | "input" | "transcript")
            ) {
                actions.push(ev["kind"].clone());
            }
        }
        println!("clip={i} stopped={stopped:?} events={actions:?}");
        let barges = actions.iter().filter(|e| *e == "barge").count();
        if i < 6 && (stopped.is_some() || !actions.is_empty())
            || i >= 6
                && (stopped.is_none() || barges != 0 || !actions.iter().any(|a| a == "transcript"))
        {
            mismatches.push(i);
        }
    }
    assert!(mismatches.is_empty(), "unexpected clips: {mismatches:?}");
    // 解码迟到、输入失步或切换场景，不应中断下一轮。
    let old = ctrl.player.lock().unwrap().begin();
    pipe.playback_at_onset = Some(old);
    let new = ctrl.player.lock().unwrap().begin();
    assert!(ctrl.enqueue(new, &[0.25; 512]));
    assert!(!pipe.interrupt(&ctrl, false));
    pipe.playback_at_onset = Some(new);
    ctrl.reset.store(true, Ordering::Release);
    assert!(!pipe.interrupt(&ctrl, false));
    ctrl.reset.store(false, Ordering::Release);
    pipe.active_epoch = ctrl.scene.lock().unwrap().epoch.wrapping_add(1);
    assert!(!pipe.interrupt(&ctrl, false));
    assert_eq!(ctrl.player.lock().unwrap().next(), Some(0.25));
    Ok(())
}

#[test]
fn backchannel_is_not_a_turn_or_a_blanket_prefix_filter() {
    for text in [
        "嗯嗯，嗯！",
        "啊，哦。",
        "对对对对",
        "好，好的",
        "嗯，明白了",
        "噢，你继续说",
        "嗯嗯嗯嗯嗯",
        "嗯哼，嗯哼",
        "是是是是",
        "...",
        "Okay.",
    ] {
        assert!(!takes_floor(text, false, false), "{text}");
        assert!(!takes_floor(text, false, true), "{text}");
    }
    for text in [
        "嗯，不对",
        "等一下",
        "好的，改成明天",
        "天工",
        "先别说了",
        "停！",
        "怎么了？",
        "不对，重新算一下",
        "stop",
    ] {
        assert!(takes_floor(text, false, false), "{text}");
    }
    for text in ["好", "好的", "可以", "请讲", "不用", "先别"] {
        assert!(takes_floor(text, true, false), "{text}");
    }
    assert!(!takes_floor("报我！我。", false, false));
    assert!(takes_floor("报我！我。", false, true));
}

#[test]
#[ignore = "offline local ASR rows from a standup with no assistant requests"]
fn standup_as_private_negatives() -> Result<()> {
    let dir = PathBuf::from(std::env::var_os("LOCAL_BOT_STANDUP").context("standup directory")?);
    let mut total = 0;
    let mut hits = vec![];
    for i in 0..32 {
        let clip: Value =
            serde_json::from_slice(&std::fs::read(dir.join(format!("{i:03}.json")))?)?;
        for row in clip["rows"].as_array().context("rows")? {
            let text = row["text"].as_str().unwrap_or_default();
            if !discussion::has_words(text) {
                continue;
            }
            total += 1;
            // Ignore diarization/identity as a deliberate worst case. No raw transcripts in logs.
            for playing in [false, true] {
                if address::Focus::default().accept(1, 1, "me", text, playing, "")
                    || scene::Scene::default().private_instruction(text)
                {
                    hits.push((i, playing));
                }
            }
        }
    }
    println!("{total} nonempty rows x 2 conditions, hits={hits:?}");
    assert!(total >= 31 && hits.is_empty());
    Ok(())
}

#[test]
#[ignore = "offline 48 kHz capture replay, synthetic owner and visitor, no physical device"]
fn native_owner_capture_path() -> Result<()> {
    let dir = PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").context("voices")?);
    let clip = |who: usize, n: usize| -> Result<Vec<f32>> {
        let mut r = hound::WavReader::open(dir.join(format!("{who}-{n}.wav")))?;
        assert_eq!(r.spec().sample_rate, 16000);
        let mut x = vec![0.; 6400];
        x.extend(r.samples::<i16>().map(|v| v.unwrap() as f32 / 32768.));
        x.extend([0.; 25600]);
        Ok(x)
    };
    let args = json!({"sense":true,"commands":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (ctrl, mut events) = control();
    ctrl.scene.lock().unwrap().begin(&args);
    let d = pipe.diarizer.as_mut().unwrap();
    for i in 0..4 {
        d.decode(&pipe.asr, &clip(0, i)?, 5000 * (i as u64 + 1), |_| false)?;
    }
    let center = d.people.confirmed("S1").context("no center")?;
    ctrl.identity
        .lock()
        .unwrap()
        .saved(&json!({"mine":true,"confirmed":true}), center)?;
    let mut at = pipe.origin;
    // 直通、48k 往返、静音参考、40ms 延迟外放混音、仅本人录音回声。
    for path in 0..5 {
        pipe.focus = address::Focus::default();
        pipe.vad.reset();
        let mut echo = audio::Echo::new()?;
        let mut matched = [0; 2];
        let mut sent = [0; 2];
        for who in 0..2 {
            for n in [4, 6, 7, 8, 11] {
                let mut x = clip(who, n)?;
                ctrl.owner_hint.lock().unwrap().take();
                let before = sent[who];
                if path != 0 {
                    let mut reference = vec![0.; x.len()];
                    if path >= 3 {
                        if path == 4 {
                            x.fill(0.);
                        }
                        let far = clip(
                            if path == 4 { 0 } else { 1 - who },
                            if path == 4 { 6 } else { 1 },
                        )?;
                        reference
                            .iter_mut()
                            .enumerate()
                            .for_each(|(i, v)| *v = far[(i + 6400) % far.len()]);
                        for (i, v) in x.iter_mut().enumerate().skip(640) {
                            *v += 0.25 * reference[i - 640];
                        }
                    }
                    let reference = sherpa_onnx::LinearResampler::create(16000, 48000)
                        .unwrap()
                        .resample(&reference, true);
                    let up = sherpa_onnx::LinearResampler::create(16000, 48000)
                        .unwrap()
                        .resample(&x, true);
                    let mut buf = Vec::new();
                    for (mic, far) in up
                        .as_chunks::<480>()
                        .0
                        .iter()
                        .zip(reference.as_chunks::<480>().0)
                    {
                        if path >= 2 {
                            echo.process(far, mic, 40, true)?;
                            buf.extend_from_slice(&echo.take_owner_frame().context("缺少 16k 帧")?);
                        } else {
                            buf.extend_from_slice(mic);
                        }
                    }
                    x = if path >= 2 {
                        buf
                    } else {
                        sherpa_onnx::LinearResampler::create(48000, 16000)
                            .unwrap()
                            .resample(&buf, true)
                    };
                }
                let d = pipe.diarizer.as_mut().unwrap();
                let spans = d.owner_segments(&x, &ctrl.identity, true)?;
                matched[who] += usize::from(!spans.is_empty());
                for block in x.as_chunks::<512>().0 {
                    at += Duration::from_millis(32);
                    pipe.feed(&ctrl, block, at, 0)?;
                }
                while let Ok(ev) = events.try_recv() {
                    if ev["kind"] == "input" {
                        sent[who] += 1;
                    }
                    if who == 1 || path == 4 {
                        assert!(!matches!(
                            ev["kind"].as_str(),
                            Some("input" | "command" | "transcript" | "barge")
                        ));
                    }
                }
                assert!(sent[who] - before <= 1, "同句重复投递");
                if who == 0 && path != 4 && sent[who] == before {
                    println!(
                        "missed clip={n} status={:?}",
                        ctrl.owner_hint.lock().unwrap().as_ref().map(|v| v.3)
                    );
                }
                ctrl.player.lock().unwrap().cancel();
            }
        }
        println!("path={path} matched={matched:?} submitted={sent:?}");
        assert_eq!((matched[1], sent[1]), (0, 0));
        match path {
            0..=2 => assert_eq!(sent[0], 5),
            3 => assert!(sent[0] >= 4, "混响下本人插话回归"),
            _ => assert_eq!(sent[0], 0),
        }
    }
    Ok(())
}

#[test]
#[ignore = "ESC-50 toilet_flush files resampled to 16 kHz mono s16le, .wav.pcm suffix"]
fn native_flush_replay() -> Result<()> {
    let dir = PathBuf::from(std::env::var_os("LOCAL_BOT_FLUSH").context("flush clips")?);
    let mut files: Vec<_> = std::fs::read_dir(dir)?
        .filter_map(|f| f.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|ext| ext == "pcm"))
        .collect();
    files.sort();
    assert_eq!(files.len(), 40);
    let mut vad = speech::Listener::new(&root())?;
    let mut totals = [0; 3];
    for path in &files {
        let bytes = std::fs::read(path)?;
        let mut x: Vec<f32> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes(*b) as f32 / 32768.)
            .collect();
        assert_eq!(x.len(), 80000);
        x.extend([0.; 24000]);
        for playing in [false, true] {
            vad.reset();
            let mut any = [false; 3];
            for frame in x.as_chunks::<512>().0 {
                let d = vad.detect(frame, playing, true)?;
                any[0] |= d.start;
                any[1] |= vad.confirmed();
                any[2] |= d.audio.is_some();
            }
            for (n, hit) in totals.iter_mut().zip(any) {
                *n += usize::from(hit);
            }
            if any[1] || any[2] {
                println!("{:?} playing={playing} {any:?}", path.file_name());
            }
        }
    }
    println!("flush 40 x idle/playback: starts, visible, ASR = {totals:?}");
    assert_eq!(&totals[1..], &[0, 0]);
    Ok(())
}

#[test]
#[ignore = "ESC-50 toilet_flush plus an existing spoken fixture; no devices"]
fn native_flush_pipeline() -> Result<()> {
    let dir = PathBuf::from(std::env::var_os("LOCAL_BOT_FLUSH").context("flush clips")?);
    let mut files: Vec<_> = std::fs::read_dir(dir)?
        .filter_map(|f| f.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|ext| ext == "pcm"))
        .collect();
    files.sort();
    assert_eq!(files.len(), 40);
    let mut speech = hound::WavReader::open(
        PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").unwrap()).join("0-2.wav"),
    )?
    .samples::<i16>()
    .map(|s| s.unwrap() as f32 / 32768.)
    .collect::<Vec<_>>();
    speech.truncate(speech.iter().rposition(|s| s.abs() > 0.01).unwrap() + 1);
    let mut pipe = Pipeline::new(&root(), &json!({}))?;
    let mut results = vec![];
    for mode in 0..3 {
        let (ctrl, mut rx) = control();
        ctrl.listen_only.store(mode == 1, Ordering::Release);
        ctrl.scene
            .lock()
            .unwrap()
            .begin(&json!({"listen_only":mode==1}));
        let mut at = pipe.origin;
        let mut live = 0;
        let mut finals = 0;
        let mut inputs = 0;
        let mut tail_ms = 0;
        for path in &files {
            let water = std::fs::read(path)?;
            let mut x = vec![0.; 6400];
            if mode == 2 {
                x.extend_from_slice(&speech);
            }
            let boundary = x.len();
            x.extend(
                water
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|b| i16::from_le_bytes(*b) as f32 / 32768.),
            );
            x.extend([0.; 24000]);
            pipe.vad.reset();
            let mut visible = false;
            for (i, frame) in x.as_chunks::<512>().0.iter().enumerate() {
                at += Duration::from_millis(32);
                pipe.feed(&ctrl, frame, at, 0)?;
                if ctrl.activity.load(Ordering::Acquire) == 1 {
                    visible = true;
                    tail_ms = tail_ms.max(((i + 1) * 512usize).saturating_sub(boundary) / 16);
                }
                while let Ok(ev) = rx.try_recv() {
                    finals += usize::from(ev["kind"] == "transcript");
                    inputs += usize::from(ev["kind"] == "input");
                }
            }
            live += usize::from(visible);
            if mode == 2 && live >= 4 {
                break;
            }
        }
        println!("mode={mode} visible={live} finals={finals} inputs={inputs} tail_ms={tail_ms}");
        results.push((live, finals, inputs, tail_ms));
    }
    assert_eq!(&results[..2], &[(0, 0, 0, 0); 2]);
    assert_eq!((results[2].1, results[2].2), (4, 4));
    assert!(results[2].3 <= 640);
    Ok(())
}

#[test]
#[ignore = "local Chotu-TTS + ASR; 48k virtual sink, no physical devices"]
fn native_long_reply_then_followup() -> Result<()> {
    let dir = root();
    let (ctrl, events) = control();
    ctrl.speaker_online.store(true, Ordering::Release);
    ctrl.input_online.store(true, Ordering::Release);
    ctrl.aec.store(false, Ordering::Release);
    ctrl.scene.lock().unwrap().begin(&json!({}));
    let (replies, rx) = mpsc::sync_channel(128);
    let mut w = Worker {
        owner: "test".into(),
        last: Instant::now(),
        ctrl: ctrl.clone(),
        events,
        replies,
        thread: None,
    };
    let turn = ctrl.player.lock().unwrap().begin();
    let mut narrator =
        narration::Narrator::attach(&w, &json!({"voice_owner":"test","audio_turn":turn})).unwrap();
    let body = "我不太确定你说的统计图指什么。是统计图里某个角色、某个项目，还是你之前看到的一张图？我目前只能看到 example_project 工作区的会话标题和状态，没看到图片内容。你把那张图发来，或告诉我图里指的是谁，我就能帮你看看还有没有其他类型的图片。";
    let c = ctrl.clone();
    let job = thread::spawn(move || -> Result<()> {
        synth(c, tts::Voice::load(&dir)?, rx);
        Ok(())
    });
    assert!(!narrator.update(body, true, false));
    let mut consumed = 0;
    let mut rendered = Vec::new();
    let mut sound = 0;
    let mut quiet = 0;
    let mut max_quiet = 0;
    let start = Instant::now();
    loop {
        let mut p = ctrl.player.lock().unwrap();
        assert_eq!(p.turn, turn, "合成中途取消");
        for _ in 0..480 {
            let Some(x) = p.next() else { break };
            consumed += 1;
            rendered.push(x);
            if x.abs() > 0.001 {
                sound += 1;
                quiet = 0;
            } else {
                quiet += 1;
                max_quiet = max_quiet.max(quiet);
            }
        }
        if !p.busy() {
            ensure!(p.recent.ends_with("图片。"), "未交付最后一段");
            break;
        }
        drop(p);
        ensure!(
            !job.is_finished() && start.elapsed() < Duration::from_secs(90),
            "合成卡住"
        );
        thread::sleep(Duration::from_millis(10));
    }
    println!(
        "virtual output {}ms, max quiet {}ms, elapsed {:?}",
        consumed / 48,
        max_quiet / 48,
        start.elapsed()
    );
    ensure!(sound > 48000 && consumed > 480000, "长播报过早结束");
    let mut pipe = Pipeline::new(&root(), &json!({}))?;
    let x = sherpa_onnx::LinearResampler::create(48000, 16000)
        .unwrap()
        .resample(&rendered, true);
    let heard = pipe.asr.text(&x);
    println!("long reply heard={heard}");
    ensure!(max_quiet < 48000 * 2, "合成产生超过两秒的静音");
    ensure!(
        heard.contains("统计图") && heard.contains("工作区") && heard.contains("其他类型"),
        "缺少中段或末句"
    );
    let mut file = hound::WavReader::open(
        PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").unwrap()).join("0-2.wav"),
    )?;
    let mut x = vec![0.; 6400];
    x.extend(file.samples::<i16>().map(|v| v.unwrap() as f32 / 32768.));
    x.extend([0.; 25600]);
    let mut at = Instant::now();
    let mut inputs = 0;
    for frame in x.as_chunks::<512>().0 {
        at += Duration::from_millis(32);
        let t = Instant::now();
        pipe.feed(&ctrl, frame, at, 0)?;
        while let Ok(e) = w.events.try_recv() {
            if e["kind"] == "input" {
                inputs += 1;
                println!("followup final frame compute {:?}", t.elapsed());
            }
        }
    }
    assert_eq!(inputs, 1);
    drop(narrator);
    drop(w);
    job.join().unwrap()?;
    Ok(())
}

#[test]
#[ignore = "local ASR benchmark, fixed synthetic clips; no device"]
fn native_followup_cost() -> Result<()> {
    let base = PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").unwrap());
    let mut expected = Vec::new();
    for pass in 1..=3 {
        let asr = speech::Asr::new(&root())?;
        let mut times = Vec::new();
        let mut texts = Vec::new();
        for n in [2, 7, 5, 2, 7] {
            let x = hound::WavReader::open(base.join(format!("0-{n}.wav")))?
                .samples::<i16>()
                .map(|s| s.unwrap() as f32 / 32768.)
                .collect::<Vec<_>>();
            let t = Instant::now();
            texts.push(asr.text(&x));
            times.push(t.elapsed().as_millis());
        }
        println!(
            "pass={pass} ms={times:?} total={} equal={}",
            times.iter().sum::<u128>(),
            expected.is_empty() || texts == expected
        );
        if expected.is_empty() {
            expected = texts;
        } else {
            assert_eq!(texts, expected);
        }
    }
    Ok(())
}

#[test]
fn queued_audio_failure_and_stall_recovery() {
    let (ctrl, mut events) = control();
    let turn = ctrl.player.lock().unwrap().begin();
    assert!(ctrl.enqueue(turn, &[0.2, 0.3]));
    let at = Instant::now();
    {
        let mut p = ctrl.player.lock().unwrap();
        p.finish_segment(turn, true);
        assert_eq!(p.playback_status(at, false), Some("正在播报"));
        assert_eq!(p.next(), Some(0.2));
        p.last_progress = Some(at);
    }
    assert!(!ctrl.enqueue(turn, &[0.1]));
    ctrl.check_output(at + Duration::from_millis(2999));
    assert!(ctrl.player.lock().unwrap().busy());
    ctrl.check_output(at + Duration::from_secs(3));
    assert_eq!(events.try_recv().unwrap()["kind"], "notice");
    assert!(!ctrl.enqueue(turn, &[0.1]));
    let mut p = ctrl.player.lock().unwrap();
    assert!(!p.busy());
    p.tail = at + Duration::from_millis(600);
    assert_eq!(p.playback_status(at, false), Some("等待回声消退"));
    assert_eq!(p.playback_status(at, true), None);
    assert_eq!(p.playback_status(p.tail, false), None);
    let next = p.begin();
    p.finish_segment(turn, true);
    assert!(p.pending && p.turn == next);
}
#[test]
#[ignore = "uses prepared models, virtual clock and simulated output"]
fn native_recover_long_turn() -> Result<()> {
    let (ctrl, mut events) = control();
    ctrl.speaker_online.store(true, Ordering::Release);
    ctrl.aec.store(false, Ordering::Release);
    ctrl.scene.lock().unwrap().begin(&json!({}));
    let mut pipe = Pipeline::new(&root(), &json!({}))?;
    let epoch = ctrl.scene.lock().unwrap().epoch;
    assert!(
        pipe.focus
            .accept(epoch, 0, "me", "分析一下这个项目", false, "")
    );
    pipe.route(
        &ctrl,
        vec![("me".into(), "分析一下这个项目".into())],
        1,
        None,
    )?;
    let turn = ctrl.player.lock().unwrap().turn;
    assert!(ctrl.enqueue(turn, &[0.3; 480]));
    let at = pipe.origin + Duration::from_secs(35);
    pipe.feed(&ctrl, &[0.; 512], at, 0)?;
    assert!(pipe.focus.accept(epoch, 35100, "me", "然后呢", false, ""));
    ctrl.check_output(Instant::now() + Duration::from_secs(4));
    assert!(!ctrl.player.lock().unwrap().busy());
    while events.try_recv().is_ok() {}
    let file = PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").unwrap()).join("0-2.wav");
    let mut x = vec![0.; 6400];
    x.extend(
        hound::WavReader::open(file)?
            .samples::<i16>()
            .map(|s| s.unwrap() as f32 / 32768.),
    );
    x.extend([0.; 25600]);
    let mut count = 0;
    for (i, b) in x.as_chunks::<512>().0.iter().enumerate() {
        pipe.feed(
            &ctrl,
            b,
            at + Duration::from_millis(4000 + (i as u64) * 32),
            0,
        )?;
        while let Ok(ev) = events.try_recv() {
            count += usize::from(ev["kind"] == "input");
        }
    }
    assert_eq!(count, 1);
    Ok(())
}

#[test]
fn half_duplex_gap_releases_only_stalled_audio_after_first_segment() {
    let (ctrl, mut events) = control();
    let start = Instant::now();
    let turn = ctrl.player.lock().unwrap().begin();
    ctrl.aec.store(false, Ordering::Release);
    ctrl.check_output(start + Duration::from_secs(20));
    assert!(
        ctrl.player.lock().unwrap().pending,
        "首段等待不能当作续播卡住"
    );
    assert!(ctrl.enqueue(turn, &[0.5]));
    {
        let mut p = ctrl.player.lock().unwrap();
        assert_eq!(p.next(), Some(0.5));
        p.last_progress = Some(start);
        assert_eq!(p.playback_status(start, false), Some("等待续播"));
    }
    ctrl.check_output(start + Duration::from_secs(11));
    assert!(ctrl.player.lock().unwrap().pending);
    ctrl.aec.store(true, Ordering::Release);
    ctrl.check_output(start + Duration::from_secs(12));
    assert!(ctrl.player.lock().unwrap().pending);
    ctrl.aec.store(false, Ordering::Release);
    ctrl.check_output(start + Duration::from_secs(13));
    assert!(!ctrl.player.lock().unwrap().busy());
    assert!(!ctrl.enqueue(turn, &[0.7]));
    assert!(
        events.try_recv().unwrap()["text"]
            .as_str()
            .unwrap()
            .contains("续播超时")
    );
}

#[test]
#[ignore = "offline: local speech models, ESC-50 toilet_flush, 48k playback and synthetic voice fixtures"]
fn native_interference_continuity() -> Result<()> {
    let dir = |key| {
        std::env::var_os(key)
            .map(PathBuf::from)
            .context("missing replay directory")
    };
    let voices = dir("LOCAL_BOT_VARIATIONS")?;
    let flush = dir("LOCAL_BOT_FLUSH")?;
    let mut water: Vec<_> = std::fs::read_dir(flush)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|ext| ext == "pcm"))
        .collect();
    water.sort();
    assert_eq!(water.len(), 40);
    let read = |file: PathBuf| -> Result<Vec<f32>> {
        let mut r = hound::WavReader::open(file)?;
        assert_eq!(r.spec().sample_rate, 16000);
        Ok(r.samples::<i16>()
            .map(|v| v.unwrap() as f32 / 32768.)
            .collect())
    };
    let mut far = hound::WavReader::open(dir("LOCAL_BOT_VOICES")?.join("raw/quant4-1.wav"))?;
    assert_eq!((far.spec().sample_rate, far.spec().channels), (48000, 1));
    let far = far
        .samples::<f32>()
        .collect::<Result<Vec<_>, _>>()?
        .repeat(2);
    let args = json!({"sense":true,"commands":true});
    let (ctrl, mut events) = control();
    ctrl.scene.lock().unwrap().begin(&args);
    ctrl.speaker_online.store(true, Ordering::Release);
    ctrl.input_online.store(true, Ordering::Release);
    let mut pipe = Pipeline::new(&root(), &args)?;
    let d = pipe.diarizer.as_mut().unwrap();
    for n in 0..4 {
        d.decode(
            &pipe.asr,
            &read(voices.join(format!("0-{n}.wav")))?,
            5000 * (n + 1),
            |_| false,
        )?;
    }
    ctrl.identity.lock().unwrap().saved(
        &json!({"mine":true,"confirmed":true}),
        d.people.confirmed("S1").context("owner")?,
    )?;
    let mut at = pipe.origin;
    let mut cases = Vec::new();
    for path in water {
        let bytes = std::fs::read(path)?;
        let x: Vec<_> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes(*b) as f32 / 32768.)
            .collect();
        cases.push(("flush", x));
    }
    let mut click = vec![0.; 16000];
    for i in (0..16000).step_by(3200) {
        click[i..i + 36].fill(0.12);
    }
    cases.push(("click", click));
    let mut faint = read(voices.join("1-6.wav"))?;
    let peak = faint.iter().map(|x| x.abs()).fold(0f32, f32::max);
    for v in &mut faint {
        *v *= 0.019 / peak;
    }
    cases.push(("faint", faint));
    cases.push(("ack", read(dir("LOCAL_BOT_BARGE_CLIPS")?.join("0.wav"))?));
    cases.push(("visitor", read(voices.join("1-6.wav"))?));
    // 在同一轮内先交付前段，干扰后再补入后段，逐样本核对播放器输出。
    let mut candidates = 0;
    for (index, (kind, x)) in cases.iter().enumerate() {
        let turn = ctrl.player.lock().unwrap().begin();
        let split = far.len() / 2;
        ctrl.player.lock().unwrap().deadline = Some(at + Duration::from_secs(120));
        assert!(ctrl.enqueue(turn, &far[..split]));
        let mut mic = vec![0.; far.len() / 3];
        mic[16000..16000 + x.len()].copy_from_slice(x);
        let mut probed = false;
        for (i, frame) in mic.as_chunks::<512>().0.iter().enumerate() {
            at += Duration::from_millis(32);
            if i == split / 1536 {
                assert!(
                    ctrl.enqueue(turn, &far[split..]),
                    "后段被拒绝 {index} {kind}"
                );
                ctrl.player.lock().unwrap().finish_segment(turn, false);
            }
            pipe.feed(&ctrl, frame, at, 0)?;
            probed |= pipe.vad.active();
            let mut p = ctrl.player.lock().unwrap();
            assert_eq!(p.turn, turn, "误取消 {index} {kind}");
            assert!(!p.held, "误暂停 {index} {kind}");
            assert!(
                far[i * 1536..][..1536].iter().all(|v| p.next() == Some(*v)),
                "断帧 {index} {kind}"
            );
            p.last_progress = Some(at);
            p.tail = at + Duration::from_millis(640);
            drop(p);
            ctrl.check_output(at);
        }
        candidates += usize::from(probed);
        assert!(!ctrl.player.lock().unwrap().busy());
        while let Ok(ev) = events.try_recv() {
            assert!(
                !matches!(
                    ev["kind"].as_str(),
                    Some("barge" | "command" | "input" | "transcript")
                ),
                "unexpected event {index} {kind}"
            );
        }
        assert!(ctrl.running() && ctrl.duplex());
    }
    println!(
        "{} complete turns, {candidates} VAD candidates, {} samples/turn",
        cases.len(),
        far.len()
    );
    assert!(candidates > 0);
    let mut next = vec![0.; 16000];
    next.extend(read(voices.join("0-2.wav"))?);
    next.extend([0.; 25600]);
    let mut count = 0;
    for frame in next.as_chunks::<512>().0 {
        at += Duration::from_millis(32);
        pipe.feed(&ctrl, frame, at, 0)?;
        while let Ok(ev) = events.try_recv() {
            count += usize::from(ev["kind"] == "input");
        }
    }
    assert_eq!(count, 1);
    Ok(())
}

#[test]
#[ignore = "local ASR and simulated decision, no device or real model call"]
fn native_barge_decision_boundaries() -> Result<()> {
    let mut pipe = Pipeline::new(&root(), &json!({"commands":true}))?;
    for case in [
        "off", "resume", "failure", "reset", "device", "mute", "aec", "replaced", "meeting",
        "stop", "approved",
    ] {
        let (mut c, mut events) = control();
        c.input_online.store(true, Ordering::Release);
        c.speaker_online.store(true, Ordering::Release);
        match case {
            "off" => (),
            "resume" => {
                Arc::get_mut(&mut c).unwrap().judge =
                    Some(barge::Judge::Replay(|_, tx| tx.send(false).unwrap()))
            }
            "failure" => {
                Arc::get_mut(&mut c).unwrap().judge = Some(barge::Judge::Replay(|_, _| ()))
            }
            "stop" => {
                Arc::get_mut(&mut c).unwrap().judge =
                    Some(barge::Judge::Replay(|_, _| panic!("local command escaped")))
            }
            _ => allow_replay(&mut c),
        }
        let epoch = {
            let mut s = c.scene.lock().unwrap();
            s.begin(&json!({}));
            s.epoch
        };
        pipe.active_epoch = epoch;
        let t = c.player.lock().unwrap().begin();
        c.player.lock().unwrap().chat_turn = Some(7);
        assert!(c.enqueue(t, &[0.11, 0.22]));
        pipe.playback_at_onset = Some(t);
        let hold = SpeechHold::acquire(&c, t).unwrap();
        let text = if case == "stop" {
            "停止播报"
        } else {
            "不对，重新算一下"
        };
        pipe.route(
            &c,
            vec![("me".into(), text.into())],
            1,
            Some((hold, address::Focus::default())),
        )?;
        if case == "stop" {
            assert!(!c.player.lock().unwrap().busy());
            assert_eq!(events.try_recv()?["kind"], "transcript");
            assert_eq!(events.try_recv()?["action"], "stop");
            continue;
        }
        if case != "off" {
            assert_frozen(&mut c.player.lock().unwrap());
        }
        match case {
            "device" => c.invalidate_input(),
            "reset" => c.reset.store(true, Ordering::Release),
            "mute" => c.mic_muted.store(true, Ordering::Release),
            "aec" => c.resyncing.store(true, Ordering::Release),
            "meeting" => c.scene.lock().unwrap().control("meeting", 1)?,
            "replaced" => {
                let next = c.player.lock().unwrap().begin();
                assert!(c.enqueue(next, &[0.7]));
            }
            _ => (),
        }
        pipe.settle(&c);
        pipe.settle(&c);
        assert!(pipe.decision.is_none());
        if case == "approved" {
            assert_eq!(events.try_recv()?["kind"], "transcript");
            let ev = events.try_recv()?;
            assert_eq!(ev["kind"], "input");
            assert_eq!(ev["replaces"], 7);
            assert!(
                !c.consume_replacement(&json!({"turn":8,"epoch":epoch,"audio_turn":ev["turn"]}))
            );
            let permit = json!({"turn":7,"epoch":epoch,"audio_turn":ev["turn"]});
            assert!(c.consume_replacement(&permit));
            assert!(!c.consume_replacement(&permit));
            assert!(events.try_recv().is_err());
        } else {
            assert!(c.accepted.lock().unwrap().is_none());
            while let Ok(e) = events.try_recv() {
                assert_eq!(e["kind"], "notice");
            }
            let mut p = c.player.lock().unwrap();
            assert!(!p.held);
            match case {
                "replaced" => assert_eq!(p.next(), Some(0.7)),
                "meeting" => assert!(!p.busy()),
                _ => {
                    assert_eq!(p.turn, t);
                    assert_eq!(p.next(), Some(0.11));
                    assert_eq!(p.next(), Some(0.22));
                }
            }
        }
    }
    Ok(())
}

#[test]
#[ignore = "offline Chotu-TTS and TinyASR, no audio devices"]
fn native_punctuation_roundtrip() -> Result<()> {
    let root = root();
    let mut voice = tts::Voice::load(&root)?;
    let asr = speech::Asr::new(&root)?;
    let mut misses = vec![];
    for (i, (body, words)) in [
        ("你好。今天我们去北京。明天我们去上海。", ["北京", "上海"]),
        (
            "你准备好了吗？我们先去图书馆。然后去动物园。",
            ["图书馆", "动物园"],
        ),
        (
            "我在。你想聊点什么？你可以问我天气，也可以让我帮你整理文件。",
            ["天气", "文件"],
        ),
        (
            "好的！已经为你整理好了。第一项是苹果。第二项是香蕉。第三项是西瓜。",
            ["香蕉", "西瓜"],
        ),
        (
            "你是想查看今天的天气吗？还是想知道明天的天气？出门记得带雨伞。",
            ["明天", "雨伞"],
        ),
        (
            "当然可以。\n\n你喜欢什么颜色？\n\n我喜欢蓝色和红色。",
            ["蓝色", "红色"],
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let (ctrl, events) = control();
        ctrl.speaker_online.store(true, Ordering::Release);
        let (replies, rx) = mpsc::sync_channel(32);
        let w = Worker {
            ctrl: ctrl.clone(),
            events,
            replies,
            owner: "test".into(),
            last: Instant::now(),
            thread: None,
        };
        let mut narrator = narration::Narrator::attach(&w, &json!({"voice_owner":"test"})).unwrap();
        assert!(!narrator.update(body, true, false));
        let mut samples = vec![];
        let mut parts = vec![];
        for r in rx.try_iter() {
            if r.text.is_empty() {
                break;
            }
            parts.push(r.text.clone());
            voice.feed(&r.text, &ctrl.stop, |pcm| {
                samples.extend_from_slice(pcm);
                true
            })?;
        }
        let x = sherpa_onnx::LinearResampler::create(48000, 16000)
            .unwrap()
            .resample(&samples, true);
        let heard = asr.text(&x);
        println!(
            "{i} sent={parts:?} duration={}ms heard={heard}",
            samples.len() / 48
        );
        if !words.iter().all(|w| heard.contains(w)) {
            misses.push(i);
        }
    }
    assert!(misses.is_empty(), "missing tail words in {misses:?}");
    let mut callbacks = 0;
    voice.feed(
        "你好。还有下一句吗？",
        &AtomicBool::new(false),
        |_| {
            callbacks += 1;
            false
        },
    )?;
    assert_eq!(callbacks, 1, "回调拒绝后不应再合成下一句");
    Ok(())
}

#[test]
fn punctuation_in_stream_never_ends_turn_before_final_text() {
    let (ctrl, events) = control();
    ctrl.speaker_online.store(true, Ordering::Release);
    let (replies, rx) = mpsc::sync_channel(8);
    let w = Worker {
        ctrl: ctrl.clone(),
        events,
        replies,
        owner: "test".into(),
        last: Instant::now(),
        thread: None,
    };
    let mut n = narration::Narrator::attach(&w, &json!({"voice_owner":"test"})).unwrap();
    let mut body = String::new();
    for sentence in ["我在。", "你想聊点什么？", "那就明天见！"] {
        body.push_str(sentence);
        assert!(n.update(&body, false, false));
        thread::sleep(Duration::from_millis(175));
        assert!(n.update(&body, false, false));
        assert_eq!(rx.try_recv().unwrap().text, sentence);
        assert!(rx.try_recv().is_err());
    }
    let turn = ctrl.player.lock().unwrap().turn;
    body.push_str("记得带伞");
    assert!(!n.update(&body, true, false));
    let tail = rx.try_recv().unwrap();
    assert_eq!((tail.turn, tail.text.as_str()), (turn, "记得带伞"));
    let end = rx.try_recv().unwrap();
    assert_eq!((end.turn, end.text.as_str()), (turn, ""));
    assert!(rx.try_recv().is_err());
}

#[test]
#[ignore = "local TinyASR, CAM++ and 16 kHz synthetic question, no devices"]
fn native_workspace_question() -> Result<()> {
    let query = PathBuf::from(std::env::var_os("LOCAL_BOT_QUERY").context("query fixture")?);
    let voices = PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").context("voices")?);
    let read = |p: &Path| -> Result<Vec<f32>> {
        let mut wav = hound::WavReader::open(p)?;
        assert_eq!(wav.spec().sample_rate, 16000);
        Ok(wav
            .samples::<i16>()
            .map(|v| v.unwrap() as f32 / 32768.)
            .collect())
    };
    let audio = read(&query)?;
    let args = json!({"sense":true,"commands":true});
    let mut pipe = Pipeline::new(&root(), &args)?;
    let (ctrl, mut events) = control();
    ctrl.scene.lock().unwrap().begin(&args);
    let mut at = pipe.origin;
    let raw = pipe.asr.text(&audio);
    println!("ASR: {raw}");
    let mut run = |pipe: &mut Pipeline, samples: &[f32]| -> Result<Vec<Value>> {
        let mut x = vec![0.; 6400];
        x.extend_from_slice(samples);
        x.extend([0.; 25600]);
        for b in x.as_chunks::<512>().0 {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, b, at, 0)?;
        }
        let mut inputs = vec![];
        while let Ok(ev) = events.try_recv() {
            if ev["kind"] == "input" {
                inputs.push(ev);
            }
        }
        let scene = ctrl.scene.lock().unwrap().view();
        println!(
            "mode={} counts={:?} inputs={} hint={:?}",
            scene["label"],
            pipe.counts,
            inputs.len(),
            ctrl.owner_hint.lock().unwrap().as_ref().map(|v| v.3)
        );
        Ok(inputs)
    };
    let check = |inputs: Vec<Value>| {
        assert_eq!(inputs.len(), 1);
        assert_eq!(inputs[0]["isolated"], false);
        assert!(inputs[0]["text"].as_str().unwrap().contains("默认工作"));
    };
    for _ in 0..3 {
        check(run(&mut pipe, &audio)?);
    }
    let other = read(&voices.join("1-2.wav"))?;
    assert!(run(&mut pipe, &other)?.is_empty());
    assert!(
        !ctrl.scene.lock().unwrap().public(),
        "一个未确认候选不应永久改场景"
    );
    check(run(&mut pipe, &audio)?);
    assert!(run(&mut pipe, &other)?.is_empty());
    assert!(ctrl.scene.lock().unwrap().public(), "两人已确认，必须隔离");
    assert!(run(&mut pipe, &audio)?.is_empty());
    ctrl.scene.lock().unwrap().control("personal", 1)?;
    check(run(&mut pipe, &audio)?);
    let d = pipe.diarizer.as_ref().unwrap();
    ctrl.identity.lock().unwrap().saved(
        &json!({"mine":true,"confirmed":true}),
        d.people.confirmed("S1").context("S1")?,
    )?;
    check(run(&mut pipe, &audio)?);
    assert!(run(&mut pipe, &other)?.is_empty());
    Ok(())
}

#[test]
#[ignore = "paced synthetic 16k mono fixtures, no microphone"]
fn zoo_paced() -> Result<()> {
    let dir = PathBuf::from(std::env::var("ZOO_FIXTURES")?);
    for (name, weak) in [("head", false), ("head", true), ("task", false)] {
        let mut f = hound::WavReader::open(dir.join(format!("{name}.wav")))?;
        assert_eq!((f.spec().channels, f.spec().sample_rate), (1, 16000));
        let mut pcm = f
            .samples::<i16>()
            .map(|v| v.unwrap() as f32 / 32768.)
            .collect::<Vec<_>>();
        let onset = pcm.iter().position(|x| x.abs() > 0.01).context("silent")?;
        let end = pcm.iter().rposition(|x| x.abs() > 0.01).unwrap();
        pcm.truncate(end + 1);
        pcm.drain(..onset);
        let speech = pcm.len() / 16;
        let lead = if weak { 1500 } else { 0 };
        if weak {
            for x in pcm.iter_mut().take(9600) {
                *x *= 0.1;
            }
            pcm.splice(..0, std::iter::repeat_n(0., lead * 16));
        }
        pcm.resize(pcm.len() + 32000, 0.);
        let (tx, mut events) = tokio::sync::mpsc::channel(32);
        let mut ctrl = Control::new(tx, true);
        ctrl.zoo = true;
        let c = Arc::new(ctrl);
        c.input_online.store(true, Ordering::Release);
        let args = json!({"sense":false});
        c.scene.lock().unwrap().begin(&args);
        let load = Instant::now();
        let mut pipe = Pipeline::new(&root(), &args)?;
        let init = load.elapsed();
        let start = Instant::now();
        let mut first = None;
        let mut updates = 0;
        let mut rows = vec![];
        for (i, frame) in pcm.as_chunks::<512>().0.iter().enumerate() {
            thread::sleep(
                Duration::from_millis((i as u64 + 1) * 32).saturating_sub(start.elapsed()),
            );
            pipe.feed(&c, frame, Instant::now(), 0)?;
            if let Some(text) = c.partial.lock().unwrap().take()
                && !text.is_empty()
            {
                updates += 1;
                first.get_or_insert(start.elapsed().as_millis().saturating_sub(lead as u128));
            }
            while let Ok(ev) = events.try_recv() {
                if ev["kind"] == "input" {
                    rows.push((start.elapsed().as_millis(), ev["text"].clone()));
                }
            }
        }
        println!(
            "{name} weak={weak} init={init:?} speech={speech} first={first:?} previews={updates} lag={:?} inputs={rows:?}",
            rows.first().map(|r| r.0 as i64 - (lead + speech) as i64)
        );
        assert_eq!(rows.len(), 1);
        assert!(updates > 1 && first.is_some_and(|v| v < speech as u128));
        let text = rows[0].1.as_str().unwrap();
        assert!(if name == "head" {
            text.starts_with("天工") && text.contains("上海")
        } else {
            text.contains("春游")
        });
    }
    Ok(())
}
