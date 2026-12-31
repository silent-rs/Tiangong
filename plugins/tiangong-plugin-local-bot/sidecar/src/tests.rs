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
    println!("VoxCPM2 samples {}", pcm.len());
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
                events.push(("candidate", (i + 1) * 32))
            }
            if d.interrupt {
                events.push(("cancel", (i + 1) * 32))
            }
            if d.discarded {
                events.push(("discard", (i + 1) * 32))
            }
        }
        println!("{ms} {events:?}");
        if ms < 250 {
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
#[ignore = "requires local VoxCPM2 4bit model"]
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
        "VoxCPM2 before EOF: {first} samples in {:?}",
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
#[ignore = "requires Qwen3-ASR and a local 16 kHz mono speech fixture"]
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
        pipe.route(&ctrl, vec![("S?".into(), " …… ".into())], 0)?;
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
    pipe.route(&ctrl, vec![("重叠".into(), String::new())], 0)?;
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
    let (ctrl, mut rx) = control();
    ctrl.scene.lock().unwrap().begin(&args);
    ctrl.speaker_online.store(true, Ordering::Release);
    let mut at = pipe.origin;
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
    let peak = speech.iter().map(|v| v.abs()).fold(0f32, f32::max);
    let faint: Vec<_> = speech.iter().map(|x| x * 0.019 / peak).collect();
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
    let (ctrl, mut events) = control();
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
    let mut replay = |who, n| -> Result<Vec<Value>> {
        let mut audio = vec![0.; 6400];
        audio.extend(clip(who, n)?);
        audio.extend([0.; 25600]);
        for block in audio.as_chunks::<512>().0 {
            at += Duration::from_millis(32);
            pipe.feed(&ctrl, block, at, 0)?;
        }
        let mut results = vec![];
        while let Ok(e) = events.try_recv() {
            results.push(e);
        }
        Ok(results)
    };
    let turn = ctrl.player.lock().unwrap().begin();
    assert!(ctrl.enqueue(turn, &[0.1; 4800]));
    let actionable = |ev: &Value| {
        matches!(
            ev["kind"].as_str(),
            Some("input" | "barge" | "command" | "transcript")
        )
    };
    for i in 4..8 {
        assert!(!replay(1, i)?.iter().any(actionable));
        assert_eq!(ctrl.player.lock().unwrap().turn, turn, "访客不能打断");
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
    Ok(())
}
