(() => {
  const find = selector => pluginRoot.querySelector(selector);
  const proxy = pluginRoot.host.closest('star-mount-proxy');
  const marker = proxy.parentElement.querySelector(':scope > [data-local-bot-active]');
  if (!marker) return;
  const panel = find('#calls');
  const caps = find('#capsules');
  caps.innerHTML = `<button id="mode" aria-expanded="false" title="当前状态与判断依据"><i class="dot"></i><span>普通对话</span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>
    <button id="signal" aria-expanded="false" aria-controls="details" hidden>
      <span class="meter" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
      <span id="phase"></span><span id="partial" hidden></span>
    </button>
    <button id="tasks" aria-expanded="false" aria-label="项目资料与后台任务" title="项目资料与后台任务"><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="16" rx="3"/><path d="M9 5V3h6v2M8 11l1.5 1.5L12 10m2 2h2m-8 4h8"/></svg></button>
    <button id="settings" aria-label="语音设置" title="语音设置" aria-expanded="false"><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h5m4 0h7M4 17h9m4 0h3"/><circle cx="11" cy="7" r="2.5"/><circle cx="15" cy="17" r="2.5"/></svg></button>
    <div class="pop" id="details" hidden></div>
    <div class="pop" id="notice" role="status" hidden><span></span><button id="dismiss" aria-label="关闭提示">×</button></div>`;
  const at = selector => caps.querySelector(selector);
  const details = at('#details'), notice = at('#notice');
  const history = find('#history'), empty = find('#empty');
  const elapsed = find('#elapsed'), status = find('#call-state');
  const mic = find('#mic'), speaker = find('#speaker');
  const meter = at('.meter').querySelectorAll('i'), wave = find('.wave').querySelectorAll('i');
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
    queue.push({text, priority, key});
    queue.sort((a,b) => a.priority - b.priority);
    if (queue.length > 5) queue.pop();
    if (current && priority < current.priority) dismiss(); else present();
  }
  notice.onmouseenter = () => { hovering = true; pause(); };
  notice.onmouseleave = () => { hovering = false; resume(); };
  at('#dismiss').onclick = dismiss;
  let voiceConfig, packTimer, settingsEpoch = 0;
  function toggle(id) {
    if (open === 'settings' && at('#preview')?.dataset.busy) void call('sidecar.voice_preview_stop',{}).catch(()=>{});
    clearTimeout(packTimer); settingsEpoch++;
    open = id === open ? '' : id;
    for (const button of caps.querySelectorAll(':scope > button')) button.setAttribute('aria-expanded', String(open === button.id));
    details.hidden = !open;
    if (!open) { details.replaceChildren(); present(); return; }
    if (current) { queue.unshift(current); dismiss(); }
    renderDetails();
  }
  const caption = id => names.get(id) || (id === 'me' ? '我' : id === '重叠' ? '多人同时发言' : id === 'S?' ? '未确认发言人' : `发言人 ${id.slice(1)}`);
  const signal = at('#signal'), phase = at('#phase'), partial = at('#partial');
  const overlapNote = '部分内容无法准确区分';
  function clearCaption(state) {
    state.draft = '';
    state.rows = [];
    state.showUntil = 0;
    renderCaption(state);
  }
  // 预览只属于当前话筒，不拿上一句的声纹标签给未定稿内容署名。
  function renderCaption(state) {
    renderCall(state);
    const rows = state.rows || [];
    const draft = state.draft || '';
    const final = !draft && Date.now() < state.showUntil && rows.length;
    const [id, text] = final ? rows[rows.length - 1] : ['', draft];
    const who = draft ? (discussion ? '待区分' : '我') : final ? caption(id) : '';
    const label = who || (micMuted ? '麦克风静音' : state.playing ? '天工播报中'
      : state.micOnline === false ? (state.listenOnly ? '等待麦克风' : speakerMuted || state.speakerOnline === false ? '文字输入' : '文字输入 · 语音回复')
      : !state.started || state.micOnline === null ? '连接中' : state.phase === 2 ? '正在识别' : state.phase === 1 ? '检测到发言'
      : discussion ? `聆听 · ${names.size} 人` : '聆听中');
    if (phase.textContent !== label) phase.textContent = label;
    const kind = draft ? 'live' : final ? 'final' : 'idle';
    if (signal.dataset.asr !== kind) signal.dataset.asr = kind;
    if (partial.textContent !== text) {
      partial.hidden = !text;
      partial.textContent = text;
      // 长句始终露出末尾的新字，完整结果可在胶囊展开面板中查看。
      if (text) partial.scrollLeft = partial.scrollWidth;
    }
    if (open === 'signal') {
      const full = at('#asr-detail');
      const value = draft ? `${who}：${draft}` : rows.map(([speaker, body]) => `${caption(speaker)}：${body}`).join('\n');
      if (full.textContent !== value) {
        full.hidden = !value;
        full.textContent = value;
        if (value) full.scrollTop = full.scrollHeight;
      }
    }
  }
  function acceptConfig(data) {
    if (!data?.config) return;
    sensingReady = !!data.packs?.some(p=>p.id==='discussion' && p.ready);
    voiceConfig = data.config;
    aec = voiceConfig.aec;
  }
  async function voiceSettings(op = 'voice_settings', args = {}) {
    const epoch = ++settingsEpoch;
    clearTimeout(packTimer);
    const host = at('#voice-prefs');
    if (!host) return;
    const current = () => !disposed && epoch === settingsEpoch && open === 'settings' && host.isConnected;
    const size = n => n >= 1e9 ? `${(n/1e9).toFixed(2)} GB` : `${Math.ceil(n/1e6)} MB`;
    const controls = ['#aec','#engine','#local-only','#commands'];
    for (const el of details.querySelectorAll('#voice-prefs button, #voice-prefs select, #voice-prefs input, #aec')) el.disabled = true;
    try {
      const data = await call(`sidecar.${op}`, args);
      if (!current()) return;
      if (!data.config || !data.packs) { host.textContent = '此版本不支持资源管理'; at('#aec').disabled = !!active; return; }
      acceptConfig(data);
      const { config, packs, transfer } = data;
      const running = transfer?.running;
      const scroll = details.scrollTop;
      host.innerHTML = `<label class="row">仅本地转写<input type="checkbox" id="local-only"></label>
        <label class="row">单人通话指令<input type="checkbox" id="commands"></label>
        <label for="engine">回复播报</label><select id="engine"></select>
        <p id="voice-help"></p><button id="preview">试听声音</button><h3>本机模型</h3><div id="pack-list"></div>
        <p id="transfer" role="status"></p>`;
      const select = at('#engine');
      for (const [id,label] of [['off','关闭 · 保留文字回复'], ...packs.filter(p => !['asr','discussion'].includes(p.id)).map(p=>[p.id,p.label]), ['external','外部 Tensa · 127.0.0.1:8420']]) {
        const option = document.createElement('option'); option.value = id; option.textContent = label; select.append(option);
      }
      select.value = config.tts;
      at('#local-only').checked = config.transcribe_only;
      at('#commands').checked = config.commands;
      at('#aec').checked = config.aec;
      for (const id of controls) {
        const el = at(id);
        el.disabled = !!active || (config.transcribe_only && id !== '#local-only');
        el.onchange = () => void voiceSettings('voice_save',{tts:select.value,commands:at('#commands').checked,transcribe_only:at('#local-only').checked,aec:at('#aec').checked});
      }
      const selected = packs.find(p=>p.id===config.tts);
      const hint = config.transcribe_only ? '仅转写，不向模型提交语音，不播报。' : config.tts === 'external' ? '播报内容会发送至本机 Tensa 服务。' : config.tts === 'off' ? '语音输入，文字回复。' : selected?.ready ? '下次通话使用所选声音。' : '尚未下载所选声音，通话时仅文字回复。';
      at('#voice-help').textContent = hint + (config.tts === 'cosy' && !data.reference ? ' 首次双流需要参考音色，请准备 Piper 或先使用一次 VoxCPM2。' : '');
      const preview=at('#preview');
      preview.disabled=!!active || !!running || config.transcribe_only || config.tts==='off' || (config.tts!=='external' && !selected?.ready);
      preview.onclick=async()=>{
        if (preview.dataset.busy) { await call('sidecar.voice_preview_stop',{}).catch(()=>{}); return; }
        preview.dataset.busy='true'; preview.textContent='停止试听';
        for (const el of host.querySelectorAll('input,select,#pack-list button')) el.disabled=true;
        at('#aec').disabled=true;
        try {await call('sidecar.voice_preview',{});} catch {pop('试听失败，请检查模型、参考音色和扬声器',1);}
        finally {if(current()) void voiceSettings();}
      };
      for (const pack of packs) {
        const row = document.createElement('div'); row.className = 'row';
        const title = document.createElement('span'); title.textContent = pack.label;
        const info = document.createElement('small'); info.textContent = `${pack.ready?'已就绪':'未准备'} · ${size(pack.size)}`; title.append(info);
        const action = document.createElement('button'); action.dataset.pack = pack.id;
        if (running && transfer.pack === pack.id) {
          action.textContent = '取消'; action.onclick = () => void voiceSettings('voice_cancel');
          const bar = document.createElement('progress'); bar.max = pack.size; bar.value = transfer.bytes; title.append(bar);
          info.textContent = `${Math.floor(transfer.bytes/pack.size*100)}% · ${transfer.file || '校验中'}`;
        } else {
          action.disabled = !!active || !!running;
          action.textContent = pack.ready ? '校验修复' : '下载';
          action.onclick = () => {
            if (action.dataset.confirm === 'yes') return void voiceSettings('voice_prepare',{pack:pack.id,confirmed:true});
            action.dataset.confirm = 'yes'; action.textContent = '确认下载';
            at('#transfer').textContent = `缺失或损坏时将从模型源下载 ${pack.label}（最多 ${size(pack.size)}），保存到插件数据目录。`;
          };
        }
        row.append(title,action); at('#pack-list').append(row);
      }
      at('#transfer').textContent = transfer?.message || (active ? '挂断后可更换引擎、准备模型。' : running ? '下载中，关闭设置不影响后台任务。' : '更改自动保存。单人指令支持“挂断电话”“停止播报”“麦克风静音”。');
      if(data.invalid) at('#transfer').textContent='语音配置无效，请重新选择播报方式并保存。';
      details.scrollTop = scroll;
      if (running) packTimer = setTimeout(()=>void voiceSettings(),750);
    } catch {
      if (!current()) return;
      host.textContent = '操作失败，请检查存储权限或当前通话状态。';
      const btn=document.createElement('button');btn.textContent='重试';btn.onclick=()=>void voiceSettings();host.append(btn);
    }
  }
  let scene = null, sceneTimer, sensingReady=false, pendingVoice=null;
  const clock = seconds => seconds == null ? '' : `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
  function acceptScene(next) {
    if (disposed || !Number.isSafeInteger(next?.epoch) || next.epoch < (scene?.epoch ?? 0)) return;
    const changed = next.epoch !== scene?.epoch;
    const notesChanged=!!next.notes?.full!==!!scene?.notes?.full || !!next.notes?.count!==!!scene?.notes?.count;
    const reminder = next.reminder && next.reminder !== scene?.reminder;
    if(next.proposal && !scene?.proposal && !next.isolated) pop('有一条习惯建议待预览，点击状态栏查看。',2,'scene-rule');
    if (changed && scene) {
      for(let i=queue.length-1;i>=0;i--) if(String(queue[i].key).startsWith('agenda-'))queue.splice(i,1);
      if(String(current?.key).startsWith('agenda-'))dismiss();
      pendingVoice = null;
      if (active) { active.playback=null; active.rows=[]; active.draft=''; }
      if (chatJob?.epoch && chatJob.epoch !== next.epoch && chatJob.isolated) chatJob.expired=true;
      for (const el of history.querySelectorAll('[data-transient]')) el.remove();
    }
    scene = next; discussion = !!scene.group;
    if (changed) {
      history.toggleAttribute('data-isolated', !!next.isolated);
      at('#tasks').disabled=!!next.isolated;
      jump.hidden=!!next.isolated||!attention.unread;
      if(next.isolated){
        if(open==='tasks')toggle('');
        for(let i=queue.length-1;i>=0;i--) if(String(queue[i].key).startsWith('attention-'))queue.splice(i,1);
        if(String(current?.key).startsWith('attention-'))dismiss();
      }
    }
    at('#mode span').textContent=(scene.notes?.active?'● 记录 · ':'')+scene.label + (scene.hosting && scene.seconds!=null ? ` · ${clock(scene.seconds)}` : '');
    at('#mode').title = scene.reason;
    at('.dot').style.background = scene.meeting ? '#a78bfa' : scene.isolated ? '#38bdf8' : '#22c55e';
    if (active && !active.listenOnly) find('#call-mode').textContent=scene.label;
    if (reminder) pop(scene.reminder,2,`agenda-${scene.epoch}-${scene.reminder}`);
    const count=at('#note-count');
    if(count) count.textContent=String(scene.notes?.count||0);
    if (open==='mode' && (changed || reminder || notesChanged)) renderScene();
    else if (open==='mode' && at('#scene-clock')) at('#scene-clock').textContent=clock(scene.seconds);
  }
  async function changeScene(action, extra={}) {
    if (!scene) {
      if (action==='group'||action==='personal') {discussion=action==='group';at('#mode span').textContent=discussion?'多人讨论':'普通对话';toggle('');}
      return;
    }
    try {
      const result=await call('sidecar.scene',{...extra,owner:active?.owner,epoch:scene.epoch,action});
      acceptScene(result);
      if (open==='mode') renderScene();
      if(result.saved){toggle('');pop(`本机文字已保存至 voice/meetings/${result.saved}`);}
    } catch { if (open==='mode') at('#scene-reason').textContent='操作未完成，状态可能已变化。请检查触发词或重新打开。'; }
  }
  function renderScene(){
    details.innerHTML=`<h3>当前行为 · 自动判断</h3><p id="scene-reason"></p><p id="scene-privacy"></p><p id="scene-agenda"></p><div class="scene-actions"></div><div id="scene-rules"></div>`;
    at('#scene-reason').textContent=scene?.reason || '无需预选模式。正常交流即可，识别有误时在此纠正。';
    at('#scene-privacy').textContent=scene?.isolated ? '不带私人历史或工具。'+(scene.can_send?'仅回应明确提问或已允许的补充。':'语音仅在本机旁听。') : (active?.listenOnly?'仅本地转写':active&&!scene?.sensing?'当前仅按对话内容判断，未启用分声。':'可根据语义和发言关系调整，未授权不记录会议。');
    const add=(where,title,fn,cls='')=>{const b=document.createElement('button'); b.textContent=title;b.className=cls;b.onclick=fn;where.append(b);return b;};
    const actions=at('.scene-actions');
    add(actions,'判断有误 · 恢复普通',()=>changeScene('personal'),'choice');
    add(actions,'多人讨论 · 先旁听',()=>changeScene('group'),'choice');
    if (!scene) return;
    if (scene.meeting){
      add(actions,'结束会议',()=>changeScene('end'));
      const info=at('#scene-agenda');info.textContent=scene.reminder||'会议仅临时进行，不保存录音和纪要。';
      if (scene.hosting||scene.paused) {
        const time=document.createElement('b');time.id='scene-clock';time.textContent=clock(scene.seconds);info.prepend(`议题 ${scene.item} · `,time,'　');
        add(actions,scene.paused?'继续主持':'暂停主持',()=>changeScene(scene.paused?'resume':'pause'));
        if(scene.hosting) add(actions,'下一项',()=>changeScene('next'));
        add(actions,'延长 5 分钟',()=>changeScene('extend'));
        add(actions,'我来主持',()=>changeScene('yield'));
      } else if (!scene.notes?.only) add(actions,'请天工主持',()=>changeScene('host'));
    }
    add(actions,'只听',()=>changeScene('listen'));
    if (!scene.meeting) add(actions,'开始会议',()=>changeScene('meeting'));
    if(scene.review && scene.reminder && !active?.listenOnly){
      add(actions,'确认分享本次陈述并评审',()=>{if(!chatJob && marker.model){toggle(''); void submit('请评审刚才的方案',null,null,{share_review:true,epoch:scene.epoch});}else pop('请先选择可用模型或等待本轮结束',1);});
    }
    if(scene.meeting && scene.notes){
      const notes=document.createElement('div');notes.id='scene-notes';actions.append(notes);
      const info=document.createElement('p');info.textContent=scene.notes.active?'本机临时文字记录中 · ':scene.notes.full?'记录已达上限 · ':'未记录 · ';
      const count=document.createElement('b');count.id='note-count';count.textContent=String(scene.notes.count);info.append(count,' 段。结束会议会清除未保存文字。');notes.append(info);
      const confirmAction=(label,action,confirmLabel)=>{let confirm=false;const button=add(notes,label,()=>{if(!confirm){confirm=true;button.textContent=confirmLabel;return;} void changeScene(action,{confirmed:true});});};
      if(scene.notes.active||scene.notes.requested||scene.notes.only) add(notes,scene.notes.requested?'拒绝记录':'停止记录',()=>changeScene('notes_stop'));
      if(active && !active.listenOnly && !scene.notes.active&&!scene.notes.full)confirmAction('记录本次发言','notes_start','全员已同意，从现在起临时记录文字');
      if(scene.notes.count)confirmAction('保存本机文字','notes_save','确认保存到插件目录并停止记录');
    }
    const rules=at('#scene-rules');
    rules.innerHTML=`<h3>我的习惯</h3><p>只匹配完整触发词，引用和日常提及不触发。默认不自动保存。</p><input id="trigger" maxlength="30" aria-label="触发词" placeholder="例如：开始技术复盘"><select id="behavior" aria-label="触发行为"><option value="listen">专注倾听</option><option value="review">听完再评审</option></select>`;
    if(scene.isolated){rules.hidden=true;return;}
    const proposal=scene.proposal;
    if(proposal){at('#trigger').value=proposal.trigger;at('#behavior').value=proposal.behavior;}
    const draft=()=>({trigger:at('#trigger').value,behavior:at('#behavior').value});
    add(rules,'预览规则',()=>changeScene('propose',draft()));
    if(proposal){const preview=document.createElement('p');preview.textContent=`说“${proposal.trigger}”时${proposal.behavior==='review'?'先听，确认分享后再评审':'专注倾听，点名才回答'}。说“恢复普通”退出。相同触发词会更新原规则。`;rules.append(preview);
      add(rules,'仅本次',()=>changeScene(proposal.behavior));
      add(rules,'保存为手动',()=>changeScene('save',{...draft(),auto:false}));
      add(rules,'保存并自动触发',()=>changeScene('save',{...draft(),auto:true}));
      add(rules,'放弃',()=>changeScene('dismiss'));
    }
    for (const rule of scene.habits||[]){const item=document.createElement('div');item.className='habit';const title=document.createElement('p');title.textContent=`${rule.trigger} · ${rule.auto?'自动':'手动'} · ${rule.behavior==='review'?'评审':'倾听'}`;item.append(title);rules.append(item);
      if(rule.enabled) add(item,'使用',()=>changeScene('apply',rule));
      add(item,'修改',()=>{at('#trigger').value=rule.trigger;at('#behavior').value=rule.behavior;at('#trigger').focus();});
      add(item,rule.enabled?'停用':'启用',()=>changeScene('toggle',rule));add(item,'忘掉',()=>changeScene('forget',rule));
    }
  }
  function renderDetails() {
    const locked = active ? 'disabled' : '';
    if (open === 'mode') {
      renderScene();
    } else if (open === 'settings') {
      details.innerHTML = `<h3>语音设置</h3><label class="row">回声消除 / 外放打断<input id="aec" type="checkbox" ${locked}></label>
        <p>${active ? '回声消除需挂断后修改。' : '开启后可插话，设备失步时自动退回半双工。'}</p><p>声纹仅用于本次区分发言人，不作为授权依据。</p>`;
      if (active) {
        details.insertAdjacentHTML('afterbegin', `<label for="input-device">音频输入设备</label>
          <select id="input-device" disabled><option value="">跟随系统默认</option></select>
          <div class="row"><button id="refresh-devices">刷新列表</button><button id="retry-input">重试拾音</button></div>
          <p id="device-hint" role="status"></p>`);
        details.prepend(details.querySelector('h3'));
        bindDevices(active);
      }
      details.insertAdjacentHTML('beforeend','<section id="voice-prefs">读取本地设置…</section>');
      void voiceSettings();
      at('#aec').checked = aec;
      at('#aec').onchange = e => { aec = e.target.checked; };
    } else if (open === 'signal') {
      details.innerHTML = '<h3>本次通话</h3><p id="counts"></p><div id="asr-detail" hidden></div><div id="people"></div>' + (discussion ? '<p>可修改本次通话的发言人名称。未确认与重叠片段不强行归属。</p>' : '');
      renderCaption(active);
      updatePeople();
    } else if (open === 'tasks') {
      details.innerHTML = `<h3>项目资料</h3>
        <p>只插入文字草稿。检查后发送，资料才会进入 Bot 历史并交给所选模型。</p>
        <button class="choice" id="pick-project">选择项目目录<small>只取根目录和 docs 下的 TODO、PROGRESS、PLAN、README 等进度文档</small></button>
        <button class="choice" id="pick-files">选择文件<small>手选存档、日志或说明，最多 10 个文本文件，合计 64 KB</small></button>
        <h3>工具与上下文</h3>
        <p id="tool-status"></p>
        <button class="choice" id="compact">立即整理上下文<small>使用当前对话模型生成摘要，保留原始历史</small></button>
        <label class="row"><input id="idle-auto" type="checkbox">空闲 30 分钟后自动整理</label>
        <p>上下文达到窗口一半且有多轮历史时仅执行一次，会消耗模型额度。关闭后仅提醒。通话期间不启动。</p>
        <p id="task-note"></p>`;
      at('#tool-status').textContent = toolCount == null ? '宿主工具服务不可用，请检查宿主版本与插件权限。' : toolCount ? `已连接 ${toolCount} 个只读工具：${toolNames.join("、")}。读取项目和会话需逐次确认。` : '宿主没有开放可用工具，可手动选择资料。';
      const managerNote = managerAttached ? '已接入 Core Manager，当前未开放后台派工。' : '当前仅跟踪本次对话与项目查询，未连接后台 Worker。';
      at('#task-note').textContent = attention.maintenance ? '正在整理上下文…' : [attention.notice, managerNote].filter(Boolean).join(' ');
      const auto = at('#idle-auto');
      auto.checked = !!attention.auto;
      auto.disabled = !connected;
      auto.onchange = async () => {
        auto.disabled = true;
        try { showAttention(await call('sidecar.chat_auto',{enabled:auto.checked})); }
        catch { auto.checked = !!attention.auto; pop('保存自动整理设置失败',0); }
        finally { auto.disabled = false; }
      };
      at('#compact').disabled = !connected || !marker.model || !!active || !!chatJob || !!attention.maintenance;
      at('#compact').onclick = async () => {
        toggle('');
        try { showAttention(await call('sidecar.chat_compact',{model:marker.model})); }
        catch { pop('暂时无法整理，请在当前模型完成对话后重试',1); }
      };
      at('#pick-project').disabled = !input?.pickProject || !('webkitdirectory' in document.createElement('input'));
      at('#pick-files').disabled = !input?.pickFiles;
      at('#pick-project').onclick = () => { toggle(''); input.pickProject(); };
      at('#pick-files').onclick = () => { toggle(''); input.pickFiles(); };
    }
  }
  function bindDevices(state) {
    const select = at('#input-device'), hint = at('#device-hint');
    const retry = at('#retry-input'), refresh = at('#refresh-devices');
    const valid = () => live(state) && select.isConnected;
    const lock = value => { select.disabled = retry.disabled = refresh.disabled = value; };
    async function load() {
      lock(true);
      try {
        const { devices, selected } = await call('sidecar.input_devices', {owner:state.owner});
        if (!valid()) return;
        const names = Array.isArray(devices) ? devices : [];
        select.replaceChildren(new Option('跟随系统默认', ''));
        for (const name of names) select.add(new Option(name, name));
        if (selected && !names.includes(selected)) select.add(new Option(`${selected}（离线）`, selected));
        select.value = selected || '';
        hint.textContent = state.micOnline === false
          ? '请检查麦克风权限或切换输入设备，系统会自动重试。'
          : '切换仅对本次通话有效，不改变静音状态。';
        lock(false);
      } catch {
        if (valid()) { refresh.disabled = false; hint.textContent = '无法列出输入设备，请刷新重试。'; }
      }
    }
    async function switchInput() {
      lock(true);
      if(pendingVoice) cancelAudio(state,pendingVoice.turn);pendingVoice=null;
      state.micRevision++;
      clearCaption(state);
      try {
        const result = await call('sidecar.select_input', {owner:state.owner, device:select.value});
        if (!live(state)) return;
        state.deviceRevision = result.revision;
        state.micOnline = undefined;
        updateInput(state, {mic_revision:result.revision, mic_online:false});
        renderCaption(state);
        if (valid()) hint.textContent = '正在连接，收到音频后自动恢复拾音。';
      } catch {
        if (valid()) hint.textContent = '切换未成功，请刷新列表重试。';
      } finally { if (valid()) lock(false); }
    }
    select.onchange = retry.onclick = switchInput;
    refresh.onclick = load;
    void load();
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
        renderCaption(state);
        for (const tag of history.querySelectorAll(`[data-person="${id}"]`)) tag.textContent = next;
      };
      label.append(input); at('#people').append(label);
    }
  }
  for (const button of caps.querySelectorAll(':scope > button')) button.onclick = () => toggle(button.id);
  function outside(event) { if (open && !event.composedPath().includes(caps)) toggle(''); }
  function escape(event) {
    if (event.key !== 'Escape' || event.isComposing) return;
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
    const time = document.createElement('time');
    time.textContent = new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
    row.append(who,time);
    if (addressed && discussion) { const tag = document.createElement('em'); tag.textContent = '@天工'; row.append(tag); }
    if (id === '重叠') { text = overlapNote; pop(text,1,'overlap'); }
    row.append(document.createElement('br'),document.createTextNode(text));
    const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
    empty.hidden = true;
    history.hidden = false;
    history.append(row);
    if (history.childElementCount > 150) history.firstElementChild.remove();
    if (follow) history.scrollTop = history.scrollHeight;
    return row;
  }

  const call = async (method,data) => JSON.parse(await bridge.call(method,JSON.stringify(data)) || '{}');
  const live = state => active === state && !disposed && !panel.hidden && marker.isConnected;
  // 卡片显隐会让消息重新折行。阅读旧消息时保留首条可见消息的位置。
  function showCall() {
    const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
    const offset = row => row.getBoundingClientRect().top - history.getBoundingClientRect().top;
    const anchor = !follow && Array.from(history.children).find(row => offset(row) + row.offsetHeight > 0);
    const before = anchor && offset(anchor);
    panel.hidden = signal.hidden = !active;
    empty.hidden = !!active || !!history.childElementCount;
    if (follow) history.scrollTop = history.scrollHeight;
    else if (anchor) history.scrollTop += offset(anchor) - before;
  }
  function controls() {
    const offline = active.micOnline === false;
    mic.setAttribute('aria-pressed',String(micMuted));
    mic.querySelector('span').textContent = micMuted ? '取消静音' : offline ? '未连接' : '静音';
    mic.title = micMuted ? '取消麦克风静音' : '麦克风静音';
    speaker.hidden = active.listenOnly || !!active.ttsDisabled;
    const retry = active.speakerOnline === false;
    speaker.setAttribute('aria-pressed',String(speakerMuted || retry));
    speaker.setAttribute('aria-label',retry ? '重试扬声器' : '扬声器静音');
    speaker.querySelector('span').textContent = retry ? '重试播放' : speakerMuted ? '已静音' : '扬声器';
    speaker.title = retry ? '重新连接系统默认扬声器' : speakerMuted ? '开启扬声器' : '关闭扬声器';
  }
  function renderCall(state) {
    let kind = 'listening', text = discussion ? `聆听中 · ${names.size} 人` : '聆听中';
    if (!state.started) { kind = 'dialing'; text = '正在连接…'; }
    else if (state.playing && !speakerMuted) { kind = 'speaking'; text = '正在播报'; }
    else if (chatJob?.voice === state) { kind = 'thinking'; text = '正在回答…'; }
    else if (state.micOnline === false) {
      kind = 'offline';
      text = state.listenOnly ? '等待麦克风 · 自动重试中' : '麦克风不可用 · 可打字' + (speakerMuted || state.speakerOnline === false ? '' : '听回复');
    } else if (micMuted) { kind = 'muted'; text = '麦克风已静音'; }
    else if (state.ttsDisabled && !state.listenOnly) { text = '语音输入 · 文字回复'; }
    else if (state.speakerOnline === false && !state.listenOnly) { kind = 'offline'; text = '扬声器离线 · 文字回复'; }
    else if (state.micOnline === null) { kind = 'dialing'; text = '正在连接麦克风…'; }
    else if (state.phase === 2 || state.draft) text = '正在识别';
    else if (state.phase === 1) text = '检测到发言';
    if (panel.dataset.state !== kind) panel.dataset.state = kind;
    if (status.textContent !== text) status.textContent = text;
  }
  function stop(message = '已挂断', error = false) {
    const state = active;
    if (!state) return;
    clearCaption(state);
    active = null; pendingVoice=null; if (!disposed) refresh();
    clearTimeout(state.timer);
    call('sidecar.stop',{owner:state.owner}).then(r=>{if(!active)acceptScene(r.scene);}).catch(()=>{});
    if (open) toggle('');
    micMuted = speakerMuted = false;
    for (const tag of history.querySelectorAll('[data-person]')) delete tag.dataset.person;
    names.clear(); seen.clear(); queue.length = 0; dismiss();
    showCall();
    pop(message,error ? 0 : 2,'call-ended');
  }
  function fail(state) { if (live(state)) stop('通话失败，请检查音频设备、权限和语音模型',true); }
  function change(key, value) {
    const state = active;
    if (!state) return;
    if (key === 'mic_muted') { if(pendingVoice) cancelAudio(state,pendingVoice.turn);pendingVoice=null; micMuted = value; state.micRevision++; clearCaption(state); }
    if (key === 'speaker_muted') {
      speakerMuted = value;
      if (value) state.playback = null; // controls 会清空播放器，恢复时不补播静音期间的文字。
      state.playing = false;
      state.lastOutput = undefined;
    }
    drawLevels(state.levels.fill(0));
    renderCaption(state);
    controls();
    call('sidecar.controls',{owner:state.owner,[key]:value}).catch(()=>fail(state));
  }
  mic.onclick = () => change('mic_muted',!micMuted);
  speaker.onclick = () => {
    if (active?.speakerOnline !== false) return change('speaker_muted',!speakerMuted);
    const state = active;
    call('sidecar.controls',{owner:state.owner,retry_output:true})
      .catch(()=>{ if (live(state)) pop('无法重试扬声器，请检查系统输出设备',1); });
  };
  find('#hangup').onclick = () => stop();
  function drawLevels(levels) {
    meter.forEach((el,i) => { el.style.height = (3 + 13 * levels[i]) + 'px'; });
    wave.forEach((el,i) => {
      const distance = Math.abs(i - 4);
      el.style.transform = `scaleY(${0.14 + (0.86 - distance * 0.13) * levels[4 - distance]})`;
    });
  }
  function audio(state,frame,audible) {
    if (!state.started) return;
    const seconds = Math.floor((Date.now() - state.started)/1000);
    if (seconds !== state.seconds) {
      state.seconds = seconds;
      elapsed.textContent = [Math.floor(seconds/60),seconds%60].map(n => String(n).padStart(2,'0')).join(':');
    }
    if (!frame) return;
    if (state.echo !== frame.aec) { state.echo = frame.aec; updatePeople(); }
    const output = !speakerMuted && !state.listenOnly && state.speakerOnline !== false && frame.output > 0;
    const level = output ? frame.output : audible ? frame.input : 0;
    state.levels.push(Math.min(1,Math.sqrt((level || 0) / 250))); state.levels.shift();
    drawLevels(state.levels);
    state.phase = audible ? frame.phase : 0;
    // 跨过音节间的短暂停顿，避免颜色和读屏状态频繁跳动。
    if (output) state.lastOutput = Date.now();
    state.playing = state.lastOutput != null && Date.now() - state.lastOutput < 320;
  }
  function updateInput(state, frame) {
    if (typeof frame?.mic_online !== 'boolean' || !state.started) return;
    if (frame.mic_revision < (state.deviceRevision || 0)) return;
    // 正常设备从 play 到第一帧也有短暂间隔，避免开麦时闪现故障提示。
    if (!frame.mic_online && state.micOnline == null && Date.now() - state.started < 500) {
      state.micOnline = null;
      return;
    }
    const changed = state.deviceRevision !== frame.mic_revision;
    if (!changed && state.micOnline === frame.mic_online) return;
    const recovered = state.micOnline === false && frame.mic_online;
    state.deviceRevision = frame.mic_revision;
    state.micOnline = frame.mic_online;
    if (changed || !state.micOnline) clearCaption(state);
    controls();
    if (recovered) pop(micMuted ? '麦克风已连接，仍保持静音' : '麦克风已连接', 2);
    if (open === 'settings') at('#device-hint').textContent = state.micOnline
      ? '输入设备已连接。' : '请检查权限或切换设备，系统会自动重试。';
  }
  async function poll(state) {
    if (!live(state)) return;
    try {
      const revision = state.micRevision;
      const event = await call('sidecar.poll',{owner:state.owner});
      if (!live(state)) return;
      acceptScene(event.scene);
      if (event.kind === 'error' || event.kind === 'idle') {
        if (event.kind === 'idle') { discussion = false; at('#mode span').textContent = '普通对话'; at('.dot').style.background = ''; }
        return stop(event.text,event.kind === 'error');
      }
      if (event.kind === 'ready') {
        state.started = Date.now();
      }
      if (event.kind === 'people') { state.counts = event.text; updatePeople(); }
      if (event.kind === 'notice') {
        pop(event.text,/失败|超时|半双工/.test(event.text) ? 1 : 2);
      }
      if (typeof event.audio?.tts_disabled === 'boolean' && event.audio.tts_disabled !== state.ttsDisabled) {
        state.ttsDisabled = event.audio.tts_disabled; controls();
      }
      const online = event.audio?.speaker_online;
      if (state.started && !state.listenOnly && typeof online === 'boolean' && state.speakerOnline !== online) {
        state.speakerOnline = online;
        if (!online) {
          state.playback = null;
          state.lastOutput = undefined;
          state.playing = false;
        }
        controls();
      }
      updateInput(state, event.audio);
      const audible = !micMuted && revision === state.micRevision && event.audio?.mic_online !== false && state.micOnline !== false
        && (event.audio?.mic_revision == null || event.audio.mic_revision === state.deviceRevision);
      if (event.kind === 'transcript' && audible) {
        state.draft = '';
        state.rows = event.rows.map(([id,text]) => [id, id === '重叠' ? overlapNote : text]);
        state.showUntil = Date.now() + 3500;
        for (const [i,[id,text]] of state.rows.entries()) {
          const row=line(id,text,event.addressed && i === state.rows.length-1);
          if (scene?.isolated) row.dataset.transient='';
        }
      }
      // 最终事件和下一句预览可同时到达，后者优先。空预览只清草稿。
      if (audible && typeof event.partial === 'string') {
        state.draft = event.partial;
        if (state.draft) state.showUntil = 0;
      }
      if (event.kind === 'command' && audible && !state.listenOnly && !discussion) {
        if (event.action === 'hangup') return stop();
        if (event.action === 'mute') change('mic_muted',true);
        if (event.action === 'silent' || event.action === 'resume') change('speaker_muted',event.action === 'silent');
        if (event.action === 'stop') { state.playback = null; pop('已停止播报'); }
      }
      if(event.kind==='barge' && audible && !state.listenOnly && !scene?.isolated && chatJob?.voice===state && !chatJob.privateContext && !chatJob.cancel && event.epoch===scene?.epoch && (!chatJob.audioTurn||event.turn===chatJob.audioTurn)) void interruptJob(chatJob,state);
      if (event.kind === 'input' && !state.listenOnly) {
        if (audible) void submit(event.text,state,event.turn,event);
        else cancelAudio(state,event.turn);
      }
      audio(state,event.audio,audible);
      renderCaption(state);
      if (live(state)) state.timer = setTimeout(()=>poll(state),35);
    } catch { fail(state); }
  }
  async function start() {
    if (active || disposed) return;
    const sense=!!at('#sense')?.checked;
    const share_named=!!at('#share-named')?.checked;
    // 确认框打开期间暂存的旧通话提示不应覆盖新卡片。
    const ended = queue.findIndex(item => item.key === 'call-ended');
    if (ended !== -1) queue.splice(ended,1);
    toggle('');
    const state = {micRevision:0, listenOnly:!marker.model || !!voiceConfig?.transcribe_only, owner:crypto.randomUUID(), levels:[0,0,0,0,0]};
    active = state;
    find('#call-mode').textContent = state.listenOnly ? '仅本地转写' : discussion ? '多人讨论 · 按需回答' : '语音通话';
    elapsed.textContent = '00:00';
    drawLevels(state.levels);
    showCall(); controls(); renderCaption(state); refresh();
    // 确认按钮已移除。在本次点击内恢复输入焦点，不在轮询或识别回调中抢焦点。
    pluginRoot.host.querySelector('[data-stars-component="chat.composer"] [role="textbox"]')?.focus({preventScroll:true});
    try {
      const result = await call('sidecar.start',{owner:state.owner,aec,discussion:discussion&&!scene,sense,share_named,listen_only:state.listenOnly,speaker_muted:speakerMuted});
      if(live(state)) acceptScene(result.scene);
      if (result.missing) {
        if (live(state)) { stop('请先准备基础识别资源，多人讨论还需分声模型',true); toggle('settings'); }
        return;
      }
      if (result.listen_only && live(state)) { state.listenOnly=true; find('#call-mode').textContent='仅本地转写'; controls(); }
      if (!live(state)) { await call('sidecar.stop',{owner:state.owner}); return; }
      poll(state);
    } catch { fail(state); }
  }
  function toggleVoice() {
    if (active) return stop();

    const speak = marker.model && !voiceConfig?.transcribe_only;
    toggle('confirm');
    details.innerHTML = `<h3>开启语音对话？</h3><p>请先取得在场人员同意。不保存原始录音。${speak?'普通发言会提交给所选模型并保存在主对话，回复可能外放。':'仅本地转写，不发送模型。'}</p>
      <label class="row">本次自动区分发言人<input type="checkbox" id="sense" ${sensingReady?'checked':'disabled'}></label>
      <p>${sensingReady?'仅在本机区分本次发言人。识别需要多段发言，可能误判；已知多人在场请先在状态栏选择旁听。':'未准备多人分声，不能按声音区分旁人。多人在场请先下载分声模型或选择旁听。'}</p>
      ${speak?'<label class="row">允许发送多人点名提问、同人短追问和同意补充的问题给所选模型<input type="checkbox" id="share-named"></label>':''}
      <div class="row"><button>取消</button><button>已告知并同意，开启</button></div>`;
    details.querySelector('button').onclick = () => toggle('');
    details.querySelector('button:last-child').onclick = start;
  };
  const releases = [];
  proxy.style.flex = '1 1 0%'; proxy.style.minHeight = '0';
  const rename = () => {
    let name;
    try { name = localStorage.getItem('tiangong-local-bot-display-name')?.trim(); } catch {}
    find('#call-name').textContent = find('#title').textContent = name && name.length <= 32 ? name : '天工·中枢';
  };
  rename();
  for (const key of ['storage','tiangong:local-bot-display-name']) {
    window.addEventListener(key,rename); releases.push(()=>window.removeEventListener(key,rename));
  }
  let chatJob = null, chatTimer, connected = false, defaultModel = "", failed = false, models = [], usage;
  let attention = {}, toolCount, toolNames = [], reading = false, attentionTimer;
  let managerAttached = false;
  function updateTools(view) {
    toolCount = view.tool_count;
    toolNames = view.tools || [];
    const attached = view.manager_attached === true;
    if (managerAttached === attached) return;
    managerAttached = attached;
    if (open === 'tasks') renderDetails();
  }
  const jump = document.createElement('button');
  jump.id = 'unread'; jump.hidden = true;
  find('#messages').append(jump);
  function showAttention(next) {
    if (disposed || !Number.isSafeInteger(next?.revision) || next.revision < (attention.revision ?? 0)) return;
    if (next.revision === attention.revision && !attention.unread && next.unread) return;
    const changed = attention.revision !== next.revision;
    const wasBusy = !!attention.maintenance;
    attention = next;
    marker.dispatchEvent(new CustomEvent('local-bot:attention',{detail:next}));
    jump.hidden = !!scene?.isolated || !next.unread;
    jump.textContent = `${next.unread} 条未读 ↓`;
    if (wasBusy !== !!next.maintenance) refresh();
    if (open === "tasks" && (changed || wasBusy !== !!next.maintenance)) renderDetails();
    if (!scene?.isolated && changed && next.unread && next.notice && next.notice !== '有新回复') pop(next.notice, 1, `attention-${next.revision}`);
    void acknowledge();
  }
  async function acknowledge() {
    if (scene?.isolated || reading || disposed || !connected || !attention.unread || document.hidden || !document.hasFocus() || !marker.isConnected || chatJob || open || history.scrollHeight - history.scrollTop - history.clientHeight >= 48) return;
    reading = true;
    try { showAttention(await call('sidecar.chat_read',{revision:attention.revision})); }
    catch { /* 保留未读，下次进入前台重试 */ }
    finally { reading = false; }
  }
  jump.onclick = () => { history.scrollTop = history.scrollHeight; void acknowledge(); };
  async function checkAttention() {
    if (disposed) return;
    try {
      if (connected && !chatJob && !document.hidden) showAttention(await call('sidecar.chat_attention',{}));
    } catch { /* 临时断连不重置未读 */ }
    if (!disposed) attentionTimer = setTimeout(checkAttention, attention.maintenance ? 750 : 5000);
  }
  history.addEventListener('scroll',acknowledge);
  window.addEventListener('focus',acknowledge);
  document.addEventListener('visibilitychange',acknowledge);
  attentionTimer = setTimeout(checkAttention,5000);
  releases.push(()=>{
    clearTimeout(attentionTimer);
    history.removeEventListener('scroll',acknowledge);
    window.removeEventListener('focus',acknowledge);
    document.removeEventListener('visibilitychange',acknowledge);
  });
  const input = typeof mountComponent === 'function' ? BotInput.mount(mountComponent,find('#input'),{
    marker, send:submit, stop:cancel, voice:toggleVoice, selectModel, notify:pop, refresh,
  }) : null;
  if (!input) find('#input').textContent = '请更新天工宿主以使用共享输入组件。';
  function refresh() {
    if (disposed) return;
    if (active) renderCall(active);
    input?.update({busy:!!chatJob || !!attention.maintenance, connected, talking:!!active, lockModel:!!active && !active.listenOnly, models, usage,
      status:attention.maintenance ? "整理上下文中" : failed ? '连接失败，请重新打开' : !connected ? '连接中' : !marker.model ? '仅转写' : undefined,
    });
  }
  function selectModel(id) {
    marker.model = id || defaultModel;
    if (!marker.model) pop("请在天工设置中配置默认对话模型，或选择可用模型", 1);
    refresh();
  }
  async function interruptJob(job,state){
    if(job.interrupting || job.cancel || !job.turn) return;
    job.interrupting=true;
    try {
      const result=await call('sidecar.chat_cancel',{turn:job.turn,barge:true,owner:state.owner,epoch:scene?.epoch});
      if(result.protected){job.privateContext=true;return;}
      job.cancel=true;stopSpeech(job);
    }catch{if(live(state))pop('原回答还在结束，等待提交插话',1);}
    finally{job.interrupting=false;}
  }
  async function cancel() {
    const job = chatJob;
    if (!job && attention.maintenance) {
      try { showAttention(await call('sidecar.chat_cancel_compact',{revision:attention.revision})); }
      catch { pop('整理已结束或无法停止，请查看任务面板',1); }
      return;
    }
    if (!job) return;
    if(pendingVoice) cancelAudio(pendingVoice.state,pendingVoice.turn);
    pendingVoice=null;
    job.cancel = true;
    stopSpeech(job);
    if (job.turn) {
      try { await call('sidecar.chat_cancel',{turn:job.turn}); }
      catch { pop('停止失败，请重新打开对话',1); }
    }
  }
  // 同一轮只有一个发送循环。chat_poll 给出累计正文，而非增量；只消费未读后缀。
  function stopSpeech(job) {
    const state = job.voice;
    if (!state || state.playback !== job) return;
    state.playback = null;
    if (live(state) && job.audioTurn) cancelAudio(state,job.audioTurn);
  }
  function cancelAudio(state,turn) {
    call('sidecar.begin_reply',{owner:state.owner,turn,cancel:true}).catch(()=>{});
  }
  function speechPart(tail, done, waited) {
    // 首个自然停顿就开播；对长句和慢速无标点输出设上限，不按 token 逐字合成。
    const head = tail.match(/^.{1,64}/su)?.[0] || '';
    const pause = head.match(/^[^\p{L}\p{N}]*[\p{L}\p{N}].*?(?:[。！？!?；;，、：\n]+|[.,:](?=\s|$))[”’」』）)"']*/su);
    if (pause) return pause[0];
    if (done || head.length >= 32 || waited >= 350) return head;
    return '';
  }
  function updateSpeech(job, view) {
    const state = job.voice;
    if (!state || state.playback !== job || !live(state)) return;
    const text = view.text || '';
    // 提供方重试或改写已送播的正文时不能撤回已发出的声音，停止本轮而不重读。
    if (job.cancel || view.failed || view.cancelled || !text.startsWith(job.spoken)) {
      stopSpeech(job);
      return;
    }
    job.body = text;
    job.done = !view.busy;
    if (!job.sending) void drainSpeech(job);
  }
  async function drainSpeech(job) {
    const state = job.voice;
    const current = () => live(state) && state.playback === job && !speakerMuted && !job.cancel;
    const send = async text => {
      while (current()) {
        const result = await call('sidecar.reply',{owner:state.owner,turn:job.audioTurn,text});
        if (result.stale && current()) state.playback = null;
        if (!result.retry) return;
        // 队列满只重试未入队的片段，不能阻塞正文轮询或下一轮输入。
        await new Promise(resolve => setTimeout(resolve,150));
      }
    };
    job.sending = true;
    try {
      while (current()) {
        const tail = job.body.slice(job.spoken.length);
        if (!tail) {
          job.waitingSince = null;
          if (!job.done) return;
          if (job.audioTurn) await send(''); // 仅在最终正文耗尽后结束一次。
          if (current()) state.playback = null;
          return;
        }
        job.waitingSince ??= Date.now();
        const part = speechPart(tail,job.done,Date.now() - job.waitingSince);
        if (!part) return;
        if (!/[\p{L}\p{N}]/u.test(part)) {
          job.spoken += part;
          job.waitingSince = null;
          continue;
        }
        if (!job.audioTurn) {
          // 文字输入首次有可读片段才占用播放器，语音提问复用已有轮次。
          job.audioTurn = (await call('sidecar.begin_reply',{owner:state.owner})).turn;
          if (!job.audioTurn) { stopSpeech(job); return; }
          if (!current() && live(state)) cancelAudio(state,job.audioTurn);
          continue; // 等待期间正文可能已修订，重新取最新后缀。
        }
        job.spoken += part;
        job.waitingSince = null;
        await send(part);
      }
    } catch {
      if (current()) { stopSpeech(job); pop('语音播放失败，文本已保留',1); }
    } finally { job.sending = false; }
  }
  async function watch(job) {
    try {
      const view = await call('sidecar.chat_poll',{turn:job.turn});
      if (disposed || chatJob !== job) return;
      acceptScene(view.scene);
      if (job.expired || (view.scene && job.isolated && job.epoch!==view.scene.epoch)) { job.row?.remove(); if(view.busy){chatTimer=setTimeout(()=>watch(job),85);return;} chatJob=null;refresh();resumeVoice();return; }
      const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
      const stopped = job.cancel || view.cancelled;
      updateTools(view);
      showAttention(view.attention);
      const pending = view.attention?.compressing ? "正在整理上下文…" : view.using_tools ? '正在查询资料，请留意宿主授权窗口…' : '正在回答…';
      job.row.lastChild.textContent = stopped ? '已停止' : view.failed ? '回答失败，请检查模型配置和网络' : view.text || (view.busy ? pending : '未收到正文');
      if (!stopped && !view.failed && !view.busy && view.project_pick) {
        const choose = (label, pick) => {
          if (!pick) return;
          const button = document.createElement('button');
          button.textContent = label;
          button.onclick = () => pick(job.question);
          job.row.append(' ',button);
        };
        job.row.append(document.createElement('br'));
        if ('webkitdirectory' in document.createElement('input')) choose('选择项目目录',input?.pickProject);
        choose('选择进度文件',input?.pickFiles);
      }
      if (view.project_source && !job.source) {
        job.source = document.createElement('em');
        job.source.textContent = `已读取 ${view.project_source}`;
        job.row.querySelector('time').after(job.source);
      }
      if (follow) history.scrollTop = history.scrollHeight;
      // 读取项目、会话不等于同意向周围的人播报；本轮只展示文字。
      job.privateContext=!!view.private_context;
      if (view.private_context && job.voice && job.voice.playback === job) {
        stopSpeech(job);
        pop('本轮查询了项目或会话资料，仅显示文字，不外放');
      }
      if (!job.nativeSpeech) updateSpeech(job,view);
      if (view.busy) { chatTimer = setTimeout(()=>watch(job),85); return; }
      if (view.usage) usage = view.usage;
      if (view.tool_failed) pop("部分工具未完成，请检查授权或重试",1);
      if (view.attention?.compression) pop(`上下文：${view.attention.compression}`,2);
    } catch {
      stopSpeech(job);
      job.row.lastChild.textContent = '连接已中断，请重新打开对话查看结果';
    }
    if (!disposed && job === chatJob) { chatJob = null; refresh(); void acknowledge();resumeVoice(); }
  }
  function resumeVoice(){
    const next=pendingVoice; pendingVoice=null;
    if(!next || !live(next.state) || next.epoch!==scene?.epoch || next.revision!==next.state.micRevision || micMuted) return;
    void submit(next.text,next.state,next.turn,next.event);
  }
  async function submit(text,state,turn,event={}) {
    if (!marker.model || disposed || (state && !live(state))) return false;
    if(state && event.epoch && event.epoch!==scene?.epoch){cancelAudio(state,turn);return false;}
    if (attention.maintenance) { if(state)cancelAudio(state,turn);pop("正在整理上下文，请稍后发送",1); return false; }
    if (chatJob) {
      if (state) {
        if (event.epoch && event.epoch===scene?.epoch && chatJob.voice===state && !chatJob.privateContext) {
          // 只接续同一通话中最新的有效定稿，不触及独立后台任务。
          pendingVoice={state,turn,text,event,epoch:event.epoch,revision:state.micRevision};
          void interruptJob(chatJob,state);
        } else {pop('上一轮还在回答，本次发言仅转写',1);cancelAudio(state,turn);}
      }
      return false;
    }
    const job = {voice:state || active,audioTurn:turn,spoken:'',question:text,epoch:scene?.epoch,isolated:!!scene?.isolated};
    if (job.voice && !job.voice.listenOnly && job.voice.speakerOnline !== false && !speakerMuted) {
      if (job.voice.playback) stopSpeech(job.voice.playback);
      job.voice.playback = job;
    }
    chatJob = job; refresh();
    try {
      // 先提交给独立 Core，文字不依赖音频设备、播报队列或通话是否仍在线。
      const wantsSpeech = job.voice?.playback === job && !job.voice.ttsDisabled;
      const result = await call('sidecar.chat_send',{text,model:marker.model,effort:marker.effort || 'medium',
        ...(scene ? {epoch:scene.epoch}:{}),
        ...(state && event.epoch ? {spoken:true,voice_owner:state.owner,audio_turn:turn,epoch:event.epoch} : {}),
        ...(event.share_review ? {share_review:true,epoch:event.epoch} : {}),
        ...(wantsSpeech ? {native_speech:true,voice_owner:job.voice.owner,audio_turn:turn} : {})});
      job.isolated=!!result.isolated; job.epoch=result.scene?.epoch;
      acceptScene(result.scene);
      if (result.local) {
        if (!state && !disposed) {line('user',text).dataset.transient='';line('bot',result.local).dataset.transient='';}
        chatJob=null;refresh();resumeVoice();return true;
      }
      job.nativeSpeech = !!result.native_speech || !wantsSpeech;
      job.turn = result.turn;
      if (disposed) return true;
      if (job.cancel) void cancel();
      else if(pendingVoice?.state===job.voice && job.voice)void interruptJob(job,job.voice);
      if (!state) {const row=line('user',text);if(job.isolated) row.dataset.transient='';}
      job.row = line('bot','正在回答…');if(job.isolated) job.row.dataset.transient='';
      void watch(job);
      return true;
    } catch {
      stopSpeech(job);
      if(state && live(state))cancelAudio(state,turn);
      if (!disposed) { chatJob = null; refresh(); if(!job.cancel) pop('发送失败，请检查模型或当前状态',0);resumeVoice(); }
      return false;
    }
  }
  refresh();
  releases.push(()=>{clearTimeout(packTimer);if(at('#preview')?.dataset.busy) void call('sidecar.voice_preview_stop',{}).catch(()=>{});});
  call('sidecar.voice_settings',{}).then(data=>{if (!disposed && !settingsEpoch) acceptConfig(data);}).catch(()=>{});
  call('sidecar.chat_open',{}).then(view=>{
    if (disposed) return;
    acceptScene(view.scene); usage = view.usage; connected = true; updateTools(view);
    models = view.models;
    defaultModel = view.default_model || "";
    marker.model = view.selected_model || (view.missing_model ? "" : defaultModel);
    if (view.model_unavailable) pop("天工模型服务不可用，当前仅本地转写", 1);
    else if (view.missing_model) pop("原模型已不可用，请重新选择。当前仅本地转写", 1);
    else if (!marker.model) pop("请在天工设置中配置默认对话模型，或选择可用模型", 1);

    for (const item of view.history) {
      const row = line(item.role,item.text);
      // 历史为本地时间字符串，不经 Date 解析，避免时区转换或改写存档。
      row.querySelector('time').textContent = item.at.replace(/(\d{2}:\d{2}:\d{2})\.\d+/, '$1');
    }
    history.scrollTop = history.scrollHeight;
    showAttention(view.attention);
    if (view.busy && !view.attention?.maintenance) {
      if (view.project_question) line('user',view.project_question);
      chatJob = {turn:view.turn,question:view.project_question,row:line('bot',view.text || '正在回答…')};
      void watch(chatJob);
    }
    refresh();
  }).catch(()=>{ failed = true; refresh(); });
  async function syncScene(){
    if(disposed) return;
    if (!active && scene && (scene.isolated||open==='mode')) {
      try { acceptScene(await call('sidecar.scene',{action:'view'})); } catch { /* 不因状态同步失败中断聊天 */ }
    }
    if (!disposed) sceneTimer=setTimeout(syncScene,1000);
  }
  sceneTimer=setTimeout(syncScene,1000);releases.push(()=>clearTimeout(sceneTimer));
  const back = () => marker.dispatchEvent(new Event('local-bot:back'));
  find('#workspace').onkeydown = event => {
    if (event.key === 'Escape' && !event.isComposing && !event.composedPath().some(el => el.getAttribute?.('aria-expanded') === 'true')) back();
    event.stopPropagation();
  };
  releases.push(()=>{
    clearTimeout(chatTimer); input?.close();
    if (marker.isConnected) back();
  });
  marker.dispatchEvent(new Event('local-bot:ready'));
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
