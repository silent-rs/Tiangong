(() => {
  const find = selector => pluginRoot.querySelector(selector);
  const proxy = pluginRoot.host.closest('star-mount-proxy');
  const marker = proxy.parentElement.querySelector(':scope > [data-local-bot-active]');
  if (!marker) return;
  const panel = find('#calls');
  const caps = document.createElement('div');
  caps.className = 'caps';
  find('#capsules').append(caps);
  caps.innerHTML = `<button id="mode" aria-expanded="false"><i class="dot"></i><span>普通对话</span>⌄</button>
    <button id="signal" aria-expanded="false" hidden><span class="meter" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><span id="phase"></span></button>
    <button id="tasks" aria-expanded="false">◇ 任务 · 未连接</button>
    <button id="settings" aria-label="语音设置" title="语音设置" aria-expanded="false">⚙</button>
    <div class="pop" id="details" hidden></div>
    <div class="pop" id="notice" role="status" hidden><span></span><button id="dismiss" aria-label="关闭提示">×</button></div>`;
  const at = selector => caps.querySelector(selector);
  const details = at('#details'), notice = at('#notice');
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.innerHTML = `<time hidden></time><button id="mic" hidden></button><button id="speaker" hidden></button><output></output>`;
  panel.append(bar);
  const history = find('#history');
  history.hidden = true;
  const status = find('output');
  let speakerMuted = false;

  const names = new Map();
  let discussion = false, micMuted = false, aec = false;
  let active = null, disposed = false, open = '', timer, current, until, remaining, hovering = false;
  const queue = [], seen = new Map();
  function pause() {
    clearTimeout(timer);
    remaining = Math.max(0, until - Date.now());
  }
  function resume() {
    clearTimeout(timer);
    if (hovering || !current) return;
    until = Date.now() + remaining;
    timer = setTimeout(dismiss, remaining);
  }
  function dismiss() {
    clearTimeout(timer); current = null; notice.hidden = true; hovering = false; present();
  }
  function present() {
    if (disposed || open || current || !queue.length) return;
    current = queue.shift();
    notice.querySelector('span').textContent = current.text;
    notice.style.setProperty('--bot-accent', ['#ef4444','#d97706','#0284c7','#0d9488'][current.priority]);
    notice.hidden = false;
    remaining = [8000,6000,4000,5000][current.priority];
    resume();
  }
  function pop(text, priority = 2, key = text) {
    if (disposed) return;
    const now = Date.now();
    for (const [id, expiry] of seen) if (now >= expiry) seen.delete(id);
    if (seen.has(key)) return;
    seen.set(key, now + (key === 'overlap' ? 30000 : 3000));
    queue.push({text, priority});
    queue.sort((a,b) => a.priority - b.priority);
    if (queue.length > 5) queue.pop();
    if (current && priority < current.priority) dismiss(); else present();
  }
  notice.onmouseenter = () => { hovering = true; pause(); };
  notice.onmouseleave = () => { hovering = false; resume(); };
  at('#dismiss').onclick = dismiss;
  function toggle(id) {
    open = id === open ? '' : id;
    for (const button of caps.querySelectorAll(':scope > button')) button.setAttribute('aria-expanded', String(open === button.id));
    details.hidden = !open;
    if (!open) { present(); return; }
    if (current) { queue.unshift(current); dismiss(); }
    renderDetails();
  }
  const caption = id => names.get(id) || (id === 'me' ? '我' : id === '重叠' ? '多人同时发言' : id === 'S?' ? '未确认发言人' : `发言人 ${id.slice(1)}`);
  function renderDetails() {
    const locked = active ? 'disabled' : '';
    if (open === 'mode') {
      details.innerHTML = `<h3>行为模式</h3><button class="choice" ${locked} aria-pressed="${!discussion}">普通对话<small>单人语音对话</small></button><button class="choice" ${locked} aria-pressed="${discussion}">多人讨论<small>区分发言人，标记对天工的提问</small></button><p>${active ? "请先挂断再切换模式。" : "选择模式不会开启麦克风。"}</p>`;
      details.querySelectorAll('.choice').forEach((button,index) => button.onclick = () => {
        if (active) return;
        discussion = index === 1;
        const label = discussion ? '多人讨论' : '普通对话';
        at('#mode span').textContent = label;
        at('.dot').style.background = discussion ? '#3b82f6' : '#22c55e';
        status.textContent = discussion ? '本地识别不同发言人，开启前请告知参与者' : '';
        toggle(''); pop(`已切换至${label}`);
      });
    } else if (open === 'settings') {
      details.innerHTML = `<h3>语音设置</h3><label class="row">回声消除 / 外放打断<input id="aec" type="checkbox" ${locked}></label>
        <p>${active ? '挂断后可修改设置。' : '默认半双工。设备失步时自动退回半双工。'}</p><p>声纹仅用于本次区分发言人，不作为授权依据。</p>`;
      at('#aec').checked = aec;
      at('#aec').onchange = e => { aec = e.target.checked; };
    } else if (open === 'signal') {
      details.innerHTML = '<h3>本次通话</h3><p id="counts"></p><div id="people"></div><p>可修改本次通话的发言人名称。未确认与重叠片段不强行归属。</p>';
      updatePeople();
    } else if (open === 'tasks') {
      details.innerHTML = '<h3>后台工作</h3><p>当前宿主未提供 Bot 工作状态，无法查询任务和审批。未连接不代表没有任务。</p>';
    }
  }
  function updatePeople() {
    if (!active || open !== 'signal') return;
    at('#counts').textContent = `${active.counts || (discussion ? '等待识别发言人' : '单人通话')} · ${active.echo ? '回声消除' : '半双工'}`;
    for (const [id,name] of names) {
      if (at(`[data-person="${id}"]`)) continue;
      const label = document.createElement('label'); label.className = 'row'; label.dataset.person = id;
      label.textContent = `发言人 ${id.slice(1)}`;
      const input = document.createElement('input'); input.type = 'text'; input.value = name; input.maxLength = 20;
      const state = active;
      input.onchange = () => {
        if (active !== state) return;
        const next = input.value.trim() || `发言人 ${id.slice(1)}`;
        names.set(id,next); input.value = next;
        for (const tag of history.querySelectorAll(`[data-person="${id}"]`)) tag.textContent = next;
      };
      label.append(input); at('#people').append(label);
    }
  }
  for (const button of caps.querySelectorAll(':scope > button')) button.onclick = () => toggle(button.id);
  function outside(event) { if (open && !event.composedPath().includes(caps)) toggle(''); }
  function escape(event) {
    if (event.key !== 'Escape' || event.isComposing) return;
    if (!setup.hidden) {event.stopPropagation(); if (!saving) closeSetup(); return;}
    if (open || current) { event.stopPropagation(); if (open) toggle(''); else dismiss(); }
  }
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  function line(id, text, addressed = false) {
    if (/^S\d+$/.test(id) && !names.has(id)) {
      names.set(id, caption(id)); updatePeople(); pop(`已确认${caption(id)} · 点击语音胶囊可修改名称`,3,id);
    }
    const row = document.createElement('div'); row.className = 'entry';
    const who = document.createElement('b'); who.textContent = id === 'user' ? '我' : id === 'bot' ? find('#title').textContent : caption(id);
    if (id === 'user') row.dataset.user = '';
    if (names.has(id)) { who.dataset.person = id; who.style.setProperty('--speaker', ['#0284c7','#9363db','#d97706','#0d9488'][(Number(id.slice(1))-1)%4]); }
    const time = document.createElement('time'); time.textContent = new Date().toLocaleTimeString();
    row.append(who,time);
    if (addressed && discussion) { const tag = document.createElement('em'); tag.textContent = '@天工'; row.append(tag); }
    if (id === '重叠') { text = '部分内容无法准确区分'; pop(text,1,'overlap'); }
    row.append(document.createElement('br'),document.createTextNode(text));
    const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
    find('#empty').hidden = true;
    history.hidden = false; history.append(row);
    if (history.childElementCount > 150) history.firstElementChild.remove();
    if (follow) history.scrollTop = history.scrollHeight;
    return row;
  }

  const call = async (method,data) => JSON.parse(await bridge.call(method,JSON.stringify(data)) || '{}');
  const live = state => active === state && !disposed && !panel.hidden && marker.isConnected;
  function controls() {
    bar.hidden = !active;
    at('#signal').hidden = bar.querySelector('time').hidden = find('#mic').hidden = find('#speaker').hidden = !active;
    for (const [id, muted, label] of [['#mic',micMuted,'麦克风'],['#speaker',speakerMuted,'扬声器']]) {
      find(id).textContent = label + (muted ? ' · 静音' : ' · 开');
      find(id).setAttribute('aria-pressed',String(muted));
    }
  }
  function stop(message = '已挂断', error = false) {
    const state = active;
    if (!state) return;
    active = null; if (!disposed) refresh();
    clearTimeout(state.timer);
    call('sidecar.stop',{owner:state.owner}).catch(()=>{});
    if (open) toggle('');
    micMuted = speakerMuted = false;
    for (const tag of history.querySelectorAll('[data-person]')) delete tag.dataset.person;
    names.clear(); seen.clear(); queue.length = 0; dismiss();
    controls(); status.textContent = message;
    if (!panel.hidden) pop(message,error ? 0 : 2);
  }
  function fail(state) { if (live(state)) stop('通话失败，请检查音频设备、权限和语音模型',true); }
  function change(key, value) {
    const state = active;
    if (!state) return;
    if (key === 'mic_muted') micMuted = value;
    if (key === 'speaker_muted') speakerMuted = value;
    controls();
    call('sidecar.controls',{owner:state.owner,[key]:value}).catch(()=>fail(state));
  }
  find('#mic').onclick = () => change('mic_muted',!micMuted);
  find('#speaker').onclick = () => change('speaker_muted',!speakerMuted);
  function audio(state,frame) {
    if (!state.started || !frame) return;
    if (state.echo !== frame.aec) { state.echo = frame.aec; updatePeople(); }
    const output = frame.output > 0;
    const level = output ? frame.output : micMuted ? 0 : frame.input;
    const seconds = Math.floor((Date.now() - state.started)/1000);
    bar.querySelector('time').textContent = [Math.floor(seconds/60),seconds%60].map(n => String(n).padStart(2,'0')).join(':');
    state.levels.push(Math.min(16,3 + Math.sqrt(level || 0))); state.levels.shift();
    at('.meter').querySelectorAll('i').forEach((el,i) => { el.style.height = state.levels[i] + 'px'; });
    at('#phase').textContent = output ? '天工播报中' : micMuted ? '麦克风静音' : frame.phase === 2 ? '正在识别' : frame.phase === 1 ? '检测到发言' : Date.now() < state.showUntil ? caption(state.last) : discussion ? `聆听 · ${names.size} 人` : '聆听中';
  }
  async function poll(state) {
    if (!live(state)) return;
    try {
      const event = await call('sidecar.poll',{owner:state.owner});
      if (!live(state)) return;
      if (event.kind === 'error' || event.kind === 'idle') {
        if (event.kind === 'idle') { discussion = false; at('#mode span').textContent = '普通对话'; at('.dot').style.background = ''; }
        return stop(event.text,event.kind === 'error');
      }
      if (event.kind === 'ready') {
        state.started = Date.now();
        status.textContent = state.listenOnly ? "仅本地转写" : discussion ? "多人讨论 · 按需回答" : "语音对话";
        pop(status.textContent);
      }
      if (event.kind === 'people') { state.counts = event.text; updatePeople(); }
      if (event.kind === 'notice') {
        status.textContent = event.text;
        pop(event.text,/失败|超时|半双工/.test(event.text) ? 1 : 2);
      }
      if (event.kind === 'transcript' && !micMuted) {
        for (const [i,[id,text]] of event.rows.entries()) {
          state.last = id; state.showUntil = Date.now() + 2200;
          line(id,text,event.addressed && i === event.rows.length-1);
        }
      }
      if (event.kind === 'input' && !micMuted && !state.listenOnly) void submit(event.text,state,event.turn);
      audio(state,event.audio);
      if (live(state)) state.timer = setTimeout(()=>poll(state),35);
    } catch { fail(state); }
  }
  async function start() {
    if (active || disposed || panel.hidden) return;
    toggle('');
    const state = {listenOnly:!marker.model, owner:crypto.randomUUID(), levels:[3,3,3,3,3]};
    active = state; refresh(); controls(); at('#phase').textContent = '连接中';
    bar.querySelector('time').textContent = '00:00'; status.textContent = '正在启动本地语音…';
    try {
      await call('sidecar.start',{owner:state.owner,aec,discussion,listen_only:state.listenOnly,speaker_muted:speakerMuted});
      if (!live(state)) { await call('sidecar.stop',{owner:state.owner}); return; }
      poll(state);
    } catch { fail(state); }
  }
  function toggleVoice() {
    if (!setup.hidden) return;
    if (active) return stop();

    toggle('confirm');
    details.innerHTML = `<h3>${discussion ? '开启多人讨论？' : '开启语音对话？'}</h3><p>${discussion ? '请先取得参与者同意。' : ''}不保存原始录音。${marker.model ? (discussion ? '按讨论策略选中的提问和跟进内容' : '语音转写') + '会发送给所选模型并保存到 Bot 对话。' : '仅本地转写，不发送模型。'}</p><div class="row"><button>取消</button><button>已告知并同意，开启</button></div>`;
    details.querySelector('button').onclick = () => toggle('');
    details.querySelector('button:last-child').onclick = start;
  };
  const releases = [];
  proxy.style.flex = '1 1 0%'; proxy.style.minHeight = '0';
  const rename = () => {
    let name;
    try { name = localStorage.getItem('tiangong-local-bot-display-name')?.trim(); } catch {}
    find('#title').textContent = find('h2').textContent = name && name.length <= 32 ? name : '天工·中枢';
  };
  rename();
  for (const key of ['storage','tiangong:local-bot-display-name']) {
    window.addEventListener(key,rename); releases.push(()=>window.removeEventListener(key,rename));
  }
  const setup = find('#setup');
  let chatJob = null, chatTimer, connected = false, saving = false, failed = false, models = [], usage;
  const input = typeof mountComponent === 'function' ? BotInput.mount(mountComponent,find('#input'),{
    marker, send:submit, stop:cancel, voice:toggleVoice, configure, notify:pop, refresh,
  }) : null;
  if (!input) find('#input').textContent = '请更新天工宿主以使用共享输入组件。';
  function refresh() {
    if (disposed) return;
    input?.update({busy:!!chatJob, connected:connected && setup.hidden && !saving, talking:!!active, models, usage,
      status:failed ? '连接失败，请重新打开' : !connected ? '连接中' : !marker.model ? '仅转写' : undefined,
    });
  }
  function setModels(names,selected) {
    models = names;
    marker.model = names.includes(selected) ? selected : names[0] || '';
  }
  function configure() {
    if (active || chatJob || !connected || saving) return;
    if (open) toggle('');
    setup.hidden = false; refresh();
    find('#error').textContent = '';
    setup.elements.namedItem('url').focus();
  }
  function closeSetup() {
    setup.reset(); setup.hidden = true; refresh();
    requestAnimationFrame(() => {
      if (!disposed) pluginRoot.host.querySelector('[data-stars-component="chat.composer"] [contenteditable]')?.focus();
    });
  }
  find('#dismiss-setup').onclick = closeSetup;
  setup.onsubmit = async event => {
    event.preventDefault();
    if (saving || active || chatJob) return;
    const fields = new FormData(setup);
    const id = fields.get('model').trim();
    if (!id) {find('#error').textContent = '请填写模型 ID';return;}
    const name = fields.get('alias').trim() || id;
    const buttons = setup.querySelectorAll('button');
    saving = true; refresh(); buttons.forEach(b=>b.disabled=true);
    try {
      const result = await call('sidecar.chat_add_model',{name,model:id,url:fields.get('url').trim(),key:fields.get('key')});
      if (disposed) return;
      if (result.error) {find('#error').textContent = result.error;return;}
      if (result.name !== name) throw Error();
      setModels([...models,name],name);
      closeSetup(); pop('已选用 ' + name + '，发送消息即可测试');
    } catch { find('#error').textContent = '保存失败，请检查模型名称、插件版本和配置文件权限'; }
    finally {saving = false;buttons.forEach(b=>b.disabled=false);if (!disposed) refresh();}
  };
  async function cancel() {
    const job = chatJob;
    if (!job) return;
    job.cancel = true;
    if (job.voice && live(job.voice)) call('sidecar.begin_reply',{owner:job.voice.owner,cancel:true}).catch(()=>{});
    if (job.turn) {
      try { await call('sidecar.chat_cancel',{turn:job.turn}); }
      catch { pop('停止失败，请重新打开对话',1); }
    }
  }
  async function speak(job,text) {
    const state = job.voice;
    if (!state || !live(state) || speakerMuted || !job.audioTurn || job.cancel) return;
    const send = text => call('sidecar.reply',{owner:state.owner,turn:job.audioTurn,text});
    try {
      for (const part of text.match(/.{1,240}/gsu) || []) {
        if (!live(state) || speakerMuted || job.cancel || job !== chatJob) return;
        await send(part);
      }
      if (live(state)) await send('');
    } catch { if (live(state)) pop('语音播放失败，文本已保留',1); }
  }
  async function watch(job) {
    try {
      const view = await call('sidecar.chat_poll',{turn:job.turn});
      if (disposed || chatJob !== job) return;
      const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
      const stopped = job.cancel || view.cancelled;
      job.row.lastChild.textContent = stopped ? '已停止' : view.failed ? '回答失败，请检查 Bot 模型配置和网络' : view.text || (view.busy ? '正在回答…' : '未收到正文');
      if (follow) history.scrollTop = history.scrollHeight;
      if (view.busy) { chatTimer = setTimeout(()=>watch(job),85); return; }
      if (view.usage) usage = view.usage;
      // Only the confirmed final answer goes to the speaker.
      if (!stopped) await speak(job,view.failed ? '' : view.text);
    } catch {
      job.row.lastChild.textContent = '连接已中断，请重新打开对话查看结果';
    }
    if (!disposed && job === chatJob) { chatJob = null; refresh(); }
  }
  async function submit(text,state,turn) {
    if (!setup.hidden || !marker.model || disposed || (state && !live(state))) return false;
    if (chatJob) {
      if (state) {
        pop('上一轮还在回答，本次发言未发送',1);
        call('sidecar.reply',{owner:state.owner,turn,text:''}).catch(()=>{});
      }
      return false;
    }
    const job = {voice:state || active,audioTurn:turn};
    chatJob = job; refresh();
    try {
      if (!state && active && !active.listenOnly) {
        job.audioTurn = (await call('sidecar.begin_reply',{owner:active.owner})).turn;
      }
      if (disposed || job.cancel || (state && !live(state))) { chatJob = null; if (!disposed) refresh(); return false; }
      const result = await call('sidecar.chat_send',{text,model:marker.model,effort:marker.effort || 'medium'});
      job.turn = result.turn;
      if (disposed) return true;
      if (job.cancel) void cancel();
      if (!state) line('user',text);
      job.row = line('bot','正在回答…');
      void watch(job);
      return true;
    } catch {
      await speak(job,'');
      if (!disposed) { chatJob = null; refresh(); pop('发送失败，请检查 Bot 配置或重新打开对话',0); }
      return false;
    }
  }
  refresh();
  call('sidecar.chat_open',{}).then(view=>{
    if (disposed) return;
    usage = view.usage; connected = true;
    setModels(view.models,marker.model);

    for (const item of view.history) {
      const row = line(item.role,item.text);
      row.querySelector('time').textContent = item.at;
    }
    history.scrollTop = history.scrollHeight;
    if (view.busy) {
      chatJob = {turn:view.turn,row:line('bot',view.text || '正在回答…')};
      void watch(chatJob);
    }
    refresh();
  }).catch(()=>{ failed = true; refresh(); });
  const back = () => marker.dispatchEvent(new Event('local-bot:back'));
  find('#back').onclick = back;
  find('#workspace').onkeydown = event => {
    if (event.key === 'Escape' && !event.isComposing && setup.hidden && !event.composedPath().some(el => el.getAttribute?.('aria-expanded') === 'true')) back();
    event.stopPropagation();
  };
  releases.push(()=>{
    clearTimeout(chatTimer); input?.close();
    if (marker.isConnected) back();
  });
  marker.dispatchEvent(new Event('local-bot:ready'));
  controls();
  function visibility() { if (document.hidden) stop('窗口已隐藏，通话已结束'); }
  document.addEventListener('visibilitychange',visibility);
  registerCleanup(()=>{
    disposed = true; stop(); clearTimeout(timer);
    document.removeEventListener('visibilitychange',visibility);
    document.removeEventListener('pointerdown',outside,true);
    document.removeEventListener('keydown',escape,true);
    for (const release of releases) release();
  });
})();
