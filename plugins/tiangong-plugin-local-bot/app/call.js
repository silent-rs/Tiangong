(() => {
  const find = selector => pluginRoot.querySelector(selector);
  const proxy = pluginRoot.host.closest('star-mount-proxy');
  const marker = proxy.closest('main')?.previousElementSibling ?? proxy.previousElementSibling;
  if (!marker?.matches('[data-local-bot-active]')) return;
  const panel = find('#calls');
  const caps = find('#capsules');
  caps.innerHTML = `<button id="mode" aria-expanded="false" title="当前状态与判断依据"><i class="dot"></i><span>普通对话</span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>
    <button id="signal" aria-expanded="false" aria-controls="details" hidden>
      <span class="meter" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
      <span id="phase"></span><span id="partial" hidden></span>
    </button>
    <button id="tasks" aria-expanded="false" aria-label="项目资料与后台任务" title="项目资料与后台任务"><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="16" rx="3"/><path d="M9 5V3h6v2M8 11l1.5 1.5L12 10m2 2h2m-8 4h8"/></svg></button>
    <button id="settings" aria-label="天工·中枢设置" title="天工·中枢设置" aria-haspopup="dialog"><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h5m4 0h7M4 17h9m4 0h3"/><circle cx="11" cy="7" r="2.5"/><circle cx="15" cy="17" r="2.5"/></svg></button>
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
  let discussion = false, micMuted = false;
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
  function toggle(id) {
    open = id === open ? '' : id;
    for (const button of caps.querySelectorAll(':scope > button[aria-expanded]')) button.setAttribute('aria-expanded', String(open === button.id));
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
    const who = draft ? (discussion || state.identity ? '待区分' : '我') : final ? caption(id) : '';
    const label = who || (micMuted ? '麦克风静音' : state.paused ? state.playbackStatus : state.playing ? '天工播报中'
      : state.micOnline === false ? (state.listenOnly ? '等待麦克风' : speakerMuted || state.speakerOnline === false ? '文字输入' : '文字输入 · 语音回复')
      : !state.started || state.micOnline === null ? '连接中' : state.phase === 2 ? '正在识别' : state.phase === 1 ? '检测到发言'
      : state.playbackStatus || state.ownerStatus || (discussion ? `聆听 · ${names.size} 人` : '等待发言'));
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
  let scene = null, sceneTimer, pendingVoice=null, desktopCall=false;
  let liveAvailable=false;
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
      if (active) { active.playback=null; active.rows=[]; active.draft=''; active.examples.clear(); for(const p of caps.querySelectorAll('#people section p'))p.textContent=''; }
      if (chatJob?.isolated && chatJob.epoch !== next.epoch && !chatJob.expired) {
        chatJob.expired=true;
        endExpiredReply(chatJob);
      }
    }
    scene = next; discussion = !!scene.group;
    if (changed && connected && !scene.isolated) void syncReports();
    if (changed) {
      // 通话中消息操作不依赖场景，切模式不动列表与当前阅读位置。
      if (!active) paint();
      at('#tasks').disabled=!!next.isolated;
      refresh();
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
    if (active?.live) at('#mode span').textContent='LLaDA3.0-Live';
    if (active && !active.listenOnly) find('#call-mode').textContent=active.live?'LLaDA3.0-Live':scene.label;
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
      if(action==='notes_clear'){
        timeline=timeline.filter(row=>!row.retained);
        paint();
      }
      if(result.saved){
        toggle('');pop('已保存到中枢消息，回到私人对话后可整理。');
        for(const row of timeline)if(row.retained){row.batch=result.saved;row.retained=false;}
        paint();
      }
    } catch { if (open==='mode') at('#scene-reason').textContent='操作未完成，状态可能已变化。请检查触发词或重新打开。'; }
  }
  // Only fetch a page on demand. Transcript text never travels in routine scene polls.
  async function reviewNotes(offset=0, edit=null,batch=null) {
    const epoch=scene.epoch, panel=at('#scene-notes');
    if(!panel || scene.notes.active) return;
    const scroll=edit ? details.scrollTop : 0;
    try {
      const {page,...next}=await call('sidecar.scene',{
        batch,action:batch?'stored_preview':edit?'notes_edit':'notes_preview', owner:active?.owner, epoch, offset, ...edit,
      });
      if(disposed || !panel.isConnected || scene.epoch!==epoch || !page) return;
      acceptScene(next);
      const notes=at('#scene-notes');
      if(!notes || scene.epoch!==next.epoch) return;
      if(edit){
        const target=timeline.find(r=>r.retained===edit.seq);
        if(target){
          for(const row of timeline){
            if(!row.retained || (row!==target && (edit.scope!=='speaker' || row.corrected || row.person!==target.person || row.call!==target.call)))continue;
            row.label=edit.name || (row.person?`发言人 ${row.person.slice(1)}`:'未确认发言人');
            if(edit.scope==='line')row.corrected=true;
          }
          paint();
        }
      }
      notes.replaceChildren();
      const add=(parent,tag,text)=>{const el=document.createElement(tag);el.textContent=text;parent.append(el);return el;};
      const button=(parent,text,fn)=>{const b=add(parent,'button',text);b.onclick=fn;return b;};
      const tip=add(notes,'p',`核对发言 · ${offset+1}–${offset+page.rows.length} / ${page.total} 段。${batch?'已保存的通话消息，只读。':'整组修改仅限同一次通话，不覆盖单句修正。'}`);
      button(notes,'返回',renderScene);
      if(offset) button(notes,'上一页',()=>reviewNotes(offset-page.page,null,batch));
      if(offset+page.page<page.total) button(notes,'下一页',()=>reviewNotes(offset+page.page,null,batch));
      const model=marker.model;
      if(page.partial) add(notes,'p','记录已达上限或含截断句，草稿只能覆盖已记录部分。');
      if(page.too_large) add(notes,'p','超出单次整理上限（256 KiB），请返回保存本机文字。不会只发送一部分。');
      else if(model && !active?.listenOnly && !scene.notes.only && !scene.notes.requested) {
        const share=button(notes,'整理会议材料',()=>{
          if(!share.isConnected || scene.epoch!==next.epoch || marker.model!==model || chatJob){tip.textContent='状态已变更或模型忙，请稍后重新核对。';return;}
          if(!share.dataset.confirm){
            tip.textContent=`将全部 ${page.total} 段已记录文字、称呼和编号发给所选模型 ${model}，可能离开本机。草稿仅在当前状态显示，离开前请复制。`;
            share.dataset.confirm='yes';share.textContent='已获同意，确认发送并整理';return;
          }
          toggle('');
          void submit('整理会议材料',null,null,{share_notes:true,epoch:next.epoch,batch});
        });
        share.id='share-notes';
      }
      for(const row of page.rows){
        const box=add(notes,'section','');
        const known=/^S\d+$/.test(row.speaker);
        add(box,'b',`#${row.seq} · ${clock(Math.floor(row.ms/1000))} · 通话 ${row.call} · ${known?'发言人 '+row.speaker.slice(1):'未确认'}${row.corrected?' · 已单独修正':''}`);
        add(box,'p',row.text+(row.truncated?'（已截断）':''));
        if(batch){add(box,'small',row.name||'未命名');continue;}
        const field=add(box,'input','');field.type='text';field.value=row.name;field.maxLength=20;
        field.placeholder='姓名或称呼（可留空）';field.setAttribute('aria-label',`第 ${row.seq} 句发言人`);
        const apply=scope=>reviewNotes(offset,{scope,seq:row.seq,name:field.value.trim()});
        button(box,'只改这句',()=>apply('line'));
        if(known && !row.corrected) button(box,'改此人全部',()=>apply('speaker'));
        field.oninput=()=>{
          const dirty=field.value!==row.name;
          for(const other of notes.querySelectorAll('input,button')) if(!box.contains(other)) other.disabled=dirty;
          if(dirty)tip.textContent='请先应用本句或整组修改，再整理材料。恢复原值可取消修改。';
        };
      }
      details.scrollTop=scroll;
    } catch { if(panel.isConnected) at('#scene-reason').textContent='未能核对发言，请检查称呼或重新打开。'; }
  }
  function renderScene(){
    if (active?.live || (liveAvailable && !scene?.isolated)) {
      details.innerHTML='<h3>LLaDA3.0-Live</h3><p>单人通话由本机处理。双方文字保存在中枢消息中，不保存录音。</p>';
      return;
    }
    details.innerHTML=`<h3>当前行为 · 自动判断</h3><p id="scene-reason"></p><p id="scene-privacy"></p><p id="scene-agenda"></p><div class="scene-actions"></div><div id="scene-rules"></div>`;
    at('#scene-reason').textContent=scene?.reason || '无需预选模式。正常交流即可，识别有误时在此纠正。';
    at('#scene-privacy').textContent=scene?.isolated ? '已显示的消息仍在列表中。模型不接收私人历史或工具。'+(scene.can_send?'可点名、同人短追问和确认补充。':scene.accepts_call?'说“天工，请发表意见”即可提问，只发送点名当句。':'语音仅在本机旁听。') : (active?.listenOnly?'仅本地转写':active&&!scene?.sensing?'当前仅按对话内容判断，未启用分声。':'可根据语义和发言关系调整，未授权不记录会议。');
    const add=(where,title,fn,cls='')=>{const b=document.createElement('button'); b.textContent=title;b.className=cls;b.onclick=fn;where.append(b);return b;};
    const actions=at('.scene-actions');
    if(active?.native && active.identity) add(actions,'发言人与本人声音',()=>toggle('signal'));
    add(actions,'判断有误 · 恢复普通',()=>changeScene('personal'),'choice');
    add(actions,'多人讨论 · 先旁听',()=>changeScene('group'),'choice');
    if (!scene) return;
    if (scene.group && active && !active.listenOnly && !scene.notes?.only) {
      if (!scene.accepts_call || scene.share_named) add(actions,'仅回应点名',()=>changeScene('named_only'));
      if (scene.accepts_call) add(actions,'只旁听，不发送提问',()=>changeScene('stop_sharing'));
      if (!scene.share_named) add(actions,'本次允许同人短追问和举手补充',()=>changeScene('share_named'));
    }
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
    if(scene.notes){
      const notes=document.createElement('div');notes.id='scene-notes';actions.append(notes);
      const info=document.createElement('p');info.textContent=scene.notes.active?'本机临时文字记录中 · ':scene.notes.full?'记录已达上限 · ':'未记录 · ';
      const count=document.createElement('b');count.id='note-count';count.textContent=String(scene.notes.count);info.append(count,' 段。保存到消息后可随时回看。');notes.append(info);
      const confirmAction=(label,action,confirmLabel)=>{let confirm=false;const button=add(notes,label,()=>{
        if(!confirm){confirm=true;button.textContent=confirmLabel;return;}
        const extra=action==='notes_start'?{names:Object.fromEntries([...names].filter(([id,name])=>active?.manual.has(id)||name!==`发言人 ${id.slice(1)}`).map(([id,name])=>[id,name===`发言人 ${id.slice(1)}`?'':name]))}:{};
        void changeScene(action,{confirmed:true,...extra});
      });};
      if(scene.notes.count && !scene.notes.active && !(active && scene.notes.previous_call)) add(notes,'核对发言与整理材料',()=>reviewNotes()).id='review-notes';
      if(scene.notes.active||scene.notes.requested||scene.notes.only) add(notes,scene.notes.requested?'拒绝记录':'停止记录',()=>changeScene('notes_stop'));
      if(active && !scene.notes.previous_call && !scene.notes.active && !scene.notes.full)confirmAction('记录本次发言','notes_start','全员已同意，从现在起临时记录文字');
      if(scene.notes.count){
        confirmAction(scene.notes.previous_call?'保存上次通话':'保存到消息','notes_save','保存到中枢消息并停止记录');
        confirmAction('清除临时文字','notes_clear','确认清除未保存的发言');
      }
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
    if (open === 'dial') {
      details.innerHTML=`<h3>实时语音 · LLaDA3.0-Live</h3><p>单人通话，不区分本人和旁人。双方文字将保存在本机中枢消息中，不保存录音。请确认周围人同意，模型加载后才会开麦。</p><div class="scene-actions"><button class="choice" id="dial-live">接通单人通话</button></div>`;
      const model=marker.model;
      if(model) {
        const label=document.createElement('label');
        label.innerHTML='<input type="checkbox" id="share-live"> 允许 Bot 在文字追问时参考本次通话';
        const info=document.createElement('p');
        info.textContent=`最近 12 条定稿可按需发给 ${models.find(m=>m.key===model)?.label || '当前模型'}，可能离开本机并保留在对话历史中。不会发送录音。`;
        at('#dial-live').parentElement.before(label,info);
      }
      at('#dial-live').onclick=()=>void start(null,true,!!model && model===marker.model && at('#share-live')?.checked===true);
      at('#dial-live').focus();
    } else if (open === 'mode') {
      renderScene();
    } else if (open === 'signal') {
      details.innerHTML = '<h3>本次通话</h3><p id="counts"></p><div id="asr-detail" hidden></div><div id="people"></div>' + (discussion ? '<p>可修改本次通话的发言人名称。未确认与重叠片段不强行归属。</p>' : '');
      details.insertAdjacentHTML('beforeend', `<h3>本次输入设备</h3>
        <select id="input-device" aria-label="音频输入设备" disabled><option value="">跟随系统默认</option></select>
        <div class="row"><button id="refresh-devices">刷新列表</button><button id="retry-input">重试拾音</button></div>
        <p id="device-hint" role="status"></p>`);
      bindDevices(active);
      renderCaption(active);
      updatePeople();
    } else if (open === 'tasks') {
      details.innerHTML = `<h3>任务管理</h3><p id="task-note"></p>
        <div class="row"><button id="manager-jobs">查看任务</button><button id="manager-projects">历史工作区</button></div>
        <div id="manager-result" role="status"></div>
        <h3>最近任务回报</h3><div id="reports"></div><h3>项目资料</h3>
        <p>只插入文字草稿。检查后发送，资料才会进入 Bot 历史并交给所选模型。</p>
        <button class="choice" id="pick-project">选择项目目录<small>只取根目录和 docs 下的 TODO、PROGRESS、PLAN、README 等进度文档</small></button>
        <button class="choice" id="pick-files">选择文件<small>手选存档、日志或说明，最多 10 个文本文件，合计 64 KB</small></button>
        <h3>工具与上下文</h3>
        <p>可询问“我最近在哪些工作区工作？”或“打开上次的项目”。查询会向所选模型提供任务标题、状态和目录，不读取会话正文或项目文件。</p>
        <button class="choice" id="compact">立即整理上下文<small>使用当前对话模型生成摘要，保留原始历史</small></button>`;
      const reports = at('#reports');
      const epoch = scene?.epoch;
      const output = at('#manager-result');
      const buttons = [at('#manager-jobs'), at('#manager-projects')];
      for (const button of buttons) {
        button.disabled = !managerAvailable || !Number.isSafeInteger(epoch) || scene.isolated;
        button.onclick = async () => {
          const workspaces = button === buttons[1];
          const current = () => output.isConnected && !disposed && !scene?.isolated && scene?.epoch === epoch;
          buttons.forEach(el => { el.disabled = true; });
          output.textContent = '正在查询…';
          try {
            const data = await call('sidecar.manager_list',{epoch,workspaces});
            if (!current()) return;
            if (!Array.isArray(data.items)) throw Error('invalid response');
            output.textContent = data.items.length ? `显示 ${data.items.length} / ${data.total} 条` : '暂无记录';
            for (const item of data.items) {
              const row = document.createElement('p');
              row.textContent = workspaces ? `${item.workspace} · ${item.sessions} 个会话`
                : `${item.title || item.task || '未命名任务'} · ${{running:'执行中',idle:'空闲',completed:'已完成',failed:'失败'}[item.state] || item.state}`;
              const model = item.current_model || item.requested_config;
              if (!workspaces && model) {
                const status = {configured:'配置可解析，未在线验证',missing_reference:'模型引用已失效，请重选',missing_provider:'供应商不存在',missing_default:'未配置默认模型',invalid_configuration:'模型配置不可用'};
                const info = document.createElement('small');
                info.textContent = `${item.current_model ? '当前配置' : '派工指定'}：${model.reference || model.model || '默认路由'} · ${status[model.state] || '待核对'}`;
                row.append(document.createElement('br'),info);
              }
              output.append(row);
            }
          } catch { if (current()) output.textContent = '查询未成功，请检查宿主连接与插件授权。'; }
          finally { if (current()) buttons.forEach(el => { el.disabled = false; }); }
        };
      }
      reports.textContent = '暂无回报';
      if (Number.isSafeInteger(epoch) && !scene.isolated) {
        void call('sidecar.chat_reports',{epoch}).then(view => {
          if (!reports.isConnected || disposed || scene?.isolated || scene?.epoch !== epoch || view.epoch !== epoch || !view.reports?.length) return;
          reports.replaceChildren();
          for (const text of view.reports) {
            const row = document.createElement('p');
            row.textContent = text;
            reports.append(row);
          }
        }).catch(() => { reports.textContent = '无法读取回报'; });
      }
      const managerNote = managerStatus();
      at('#task-note').textContent = attention.maintenance ? '正在整理上下文…' : [attention.notice, managerNote].filter(Boolean).join(' ');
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
  function rememberControls(box,id,input,state) {
    const status=document.createElement('small');status.setAttribute('role','status');
    const me=document.createElement('button'), other=document.createElement('button');
    me.textContent='这是我 · 记住';other.textContent='下次也认得';
    const reset=()=>{
      other.textContent='下次也认得';delete other.dataset.consent;
      status.textContent=state.saved.has(id)?'已记住 · 改名只影响本次':state.recognized.has(id)?'声音匹配 · 可修改本次称呼':'改名默认仅本次有效。选择记住后，本机加密保存声纹和称呼，不保存录音。';
      me.hidden=other.hidden=state.saved.has(id)||state.recognized.has(id);
    };
    reset();input.addEventListener('input',reset);
    async function save(mine){
      if(!live(state) || !box.isConnected || !scene || me.disabled)return;
      const value=input.value.trim(),name=value===`发言人 ${id.slice(1)}`?'':value;
      if(!mine && (!name||name==='我')){status.textContent='先填上对方的称呼。';input.focus();input.select();return;}
      if(!mine && other.dataset.consent!==name){
        other.dataset.consent=name;other.textContent='对方已同意，记住';
        status.textContent=`仅在对方同意后，本机加密保存「${name}」的声纹和称呼。`;return;
      }
      input.disabled=me.disabled=other.disabled=true;
      try {
        const result=await call('sidecar.identity',{action:'remember',speaker:id,name,mine,confirmed:true,consent:!mine,owner:state.owner,epoch:scene.epoch});
        if(!live(state))return;
        if(!result.remembered){status.textContent='已存在相近声音、相同称呼或本人档案。未覆盖，请在设置中核对。';return;}
        state.saved.add(id);input.value=result.name;input.onchange();reset();
      }catch{status.textContent='没能记住。请确认本机钥匙串可用，或等声音稳定后再试。';}
      finally{input.disabled=me.disabled=other.disabled=false;}
    }
    me.onclick=()=>save(true);other.onclick=()=>save(false);box.append(me,other,status);
  }
  function updatePeople() {
    if (!active || open !== 'signal') return;
    const mode = active.resyncing ? '正在同步回声参考' : active.echo ? '回声消除' : '半双工';
    at('#counts').textContent = `${active.counts || (discussion ? '等待识别发言人' : '单人通话')} · ${mode}`;
    for (const [id,name] of names) {
      if (at(`[data-person="${id}"]`)) continue;
      const label = document.createElement('label'); label.className = 'row'; label.dataset.person = id;
      label.textContent = `发言人 ${id.slice(1)}`;
      const input = document.createElement('input'); input.type = 'text'; input.value = name; input.maxLength = 20;
      const state = active;
      input.onchange = () => {
        if (active !== state) return;
        const next = input.value.trim() || `发言人 ${id.slice(1)}`;
        state.manual.add(id); names.set(id,next); input.value = next;
        if(scene?.notes?.active) {
          void call('sidecar.scene',{action:'notes_name',epoch:scene.epoch,owner:state.owner,speaker:id,name:next===`发言人 ${id.slice(1)}`?'':next})
            .catch(()=>pop('称呼未写入记录，停止记录后请核对发言。',1));
        } else if(scene?.notes?.count) pop('本次改名只更新通话显示，已有记录请在会议面板核对。',2);
        renderCaption(state);
        changeLabel(id,next);
      };
      label.append(input);
      const box = document.createElement('section');box.append(label);
      if(state.identity){
        const example=document.createElement('p');example.textContent=state.examples.get(id)||'';box.append(example);
        rememberControls(box,id,input,state);
      }
      at('#people').append(box);
    }
  }
  for (const button of caps.querySelectorAll(':scope > button[aria-expanded]')) button.onclick = () => toggle(button.id);
  function outside(event) { if (open && !event.composedPath().includes(caps)) toggle(''); }
  function escape(event) {
    if (event.key !== 'Escape' || event.isComposing || !event.composedPath().includes(pluginRoot.host)) return;
    if (open || current) { event.stopPropagation(); if (open) toggle(''); else dismiss(); }
  }
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  // 所有场景共用同一条时间线；显示消息不改变模型上下文或记录权限。
  const messages = BotInput.mountHistory(history, activateMessage, () => void loadHistory());
  let timeline=[], before=null, loading=false, serial=0;
  // 会话历史与实时回报使用同一消息 ID；实时事件只补充尚未载入的记录。
  let reportHead=null, briefingHead=null, reportRequest=null;
  function missingReports() {
    return (attention.report_id && reportHead!==attention.report_id) || (attention.briefing_id && briefingHead!==attention.briefing_id);
  }
  function reportLine(text,id) {
    if (id && timeline.some(row=>row.id===id)) return;
    timeline.push({id:id||`local-report-${++serial}`,role:'notice',text,label:'任务回报',at:new Date().toLocaleTimeString('zh-CN',{hour12:false})});
    paint();
  }
  async function syncReports() {
    const id=`${attention.report_id}:${attention.briefing_id}`, epoch=scene?.epoch;
    if(disposed || !connected || !missingReports() || !scene || scene.isolated || marker.hidden) return;
    if(reportRequest?.id===id && reportRequest.epoch===epoch) return;
    const request={id,epoch};
    reportRequest=request;
    try {
      const view=await call('sidecar.chat_reports',{epoch});
      if(disposed || reportRequest!==request || scene?.isolated || scene?.epoch!==epoch || view.epoch!==epoch || !Array.isArray(view.items))return;
      const known=new Set(timeline.map(r=>r.id));
      for(const item of [...view.items].reverse()) {
        const key=`report-${item.id}`;
        if(!item.id || known.has(key) || typeof item.text!=='string') continue;
        known.add(key);
        const row=storedRow({id:key,role:'task-report',text:item.text,at:item.at,report:item});
        const index=row.at ? timeline.findIndex(r=>r.at?.length>=19 && r.at>row.at) : -1;
        if(index<0) timeline.push(row); else timeline.splice(index,0,row);
      }
      for (const item of [...(view.briefings || [])].reverse()) {
        if (!item.id || item.role!=='briefing' || known.has(item.id) || typeof item.text!=='string') continue;
        known.add(item.id);
        const row=storedRow(item);
        const index=timeline.findIndex(r=>r.at?.length>=19 && r.at>row.at);
        if(index<0) timeline.push(row); else timeline.splice(index,0,row);
      }
      distinguishReports();
      briefingHead=view.briefings?.[0]?.id;
      reportHead=view.items[0]?.id;
      paint();
      void acknowledge();
    } catch { /* 保留未读，下一次提醒检查重试。 */ }
    finally { if(reportRequest===request) reportRequest=null; }
  }
  function distinguishReports(){
    // 仅当出现同名工作区时显示短标识；后来的回报也能消除旧卡片的歧义。
    const sources=new Map();
    for(const {report} of timeline) {
      if(!report?.workspace || !report.key) continue;
      if(!sources.has(report.workspace)) sources.set(report.workspace,new Set());
      sources.get(report.workspace).add(report.key);
    }
    for(const row of timeline) {
      if(row.report && sources.get(row.report.workspace)?.size>1 && !row.report.disambiguate)
        row.report={...row.report,disambiguate:true};
    }
  }
  function paint(){
    if (disposed) return;
    const canReview=!scene?.isolated && !active;
    history.hidden=!timeline.length;empty.hidden=!!active||timeline.length>0;
    messages.update(timeline.map((r,i)=>{
      const lastInBatch=r.batch && timeline[i+1]?.batch!==r.batch;
      const rename=!r.batch && r.person && r.call===active?.owner;
      const badge=r.mention ? `${r.label} · @天工` : r.badge;
      return {...r,badge,action:lastInBatch && canReview?'核对并整理':rename?'改名':undefined};
    }), !!before && canReview);
  }
  function changeLabel(id,name){
    for(const row of timeline)if(!row.batch && !row.corrected && row.person===id && row.call===active?.owner)row.label=name;
    paint();
  }
  function setBody(row, text, streaming=false) {
    if (row.text === text && row.streaming === streaming) return;
    row.streaming = streaming;
    row.text = text;
    paint();
  }
  function endExpiredReply(job) {
    // 保留已经显示的正文，不用过期轮次的取消事件覆盖它。
    if (job.row) setBody(job.row, job.received ? job.row.text : '已停止');
  }
  let liveRevision=0, liveSyncing=false, liveWarning='';
  function mergeLive(view) {
    if(disposed || scene?.isolated || !Number.isSafeInteger(view?.revision) || view.revision<liveRevision) return;
    const changed=view.revision>liveRevision;liveRevision=view.revision;
    if(view.warning && view.warning!==liveWarning) pop(view.warning,1);
    liveWarning=view.warning||'';if(!changed) return;
    for(const item of view.rows || []) {
      if(!item.id || !item.call_id || !['user','bot'].includes(item.role)) continue;
      const idx=timeline.findIndex(r=>r.id===item.id);
      if(!item.text) { if(idx>=0) timeline.splice(idx,1); continue; }
      const row=storedRow({...item,voice:{live:true,call_id:item.call_id,interrupted:item.interrupted}});
      if(idx>=0) { timeline[idx]=row; continue; }
      const at=timeline.findIndex(r=>(r.orderAt || r.at || '').length>=19 && (r.orderAt || r.at)>item.at);
      if(at<0)timeline.push(row);else timeline.splice(at,0,row);
    }
    paint();
  }
  async function syncLive() {
    if(!liveAvailable || liveSyncing || !scene || scene.isolated || disposed) return;
    const epoch=scene.epoch;
    liveSyncing=true;
    try {
      const data=await call('sidecar.chat_live',{epoch,after:liveRevision});
      if(scene?.epoch===epoch) mergeLive(data);
    } catch { /* Retry on the next heartbeat, including after hangup. */ }
    finally {liveSyncing=false;}
  }
  function storedRow(item){
    if(item.voice?.live) return {id:item.id,role:item.role==='user'?'user':'assistant',text:item.text,at:item.at,
      label:item.role==='user'?'我':find('#title').textContent,badge:item.voice.interrupted?'语音 · 已打断':'语音'};
    if (item.role==='briefing') return {id:item.id,role:'assistant',text:item.text,at:item.at,
      label:find('#title').textContent,badge:item.reports?.length>1 ? `中枢汇报 · ${item.reports.length} 项` : '中枢汇报'};
    if (item.role==='task-report') {
      const report=item.report || {};
      return {id:item.id,role:'notice',text:item.text,label:'任务回报',at:item.at||'',
        report:{status:report.status,workspace:report.workspace?.name,key:report.workspace?.key}};
    }
    if (item.role==='report-reply') return {id:item.id,role:'notice',text:item.text,label:'任务回报',at:item.at};
    if (item.role==='report-question') return {id:item.id,role:'user',text:item.text,label:'我',at:item.at,badge:item.voice?'语音':''};
    const v=item.voice;
    if (v?.unsent) return {id:item.id,role:'user',text:item.text,label:v.name||'我',at:item.at,badge:'语音 · 未发送'};
    const label=v?.name || (item.role==='user'?'我':item.role==='bot'?find('#title').textContent:v?.speaker==='S?'?'未确认发言人':`发言人 ${v?.speaker?.slice(1) || '?'}`);
    return {id:item.id||`old-${++serial}`,role:item.role==='bot'?'assistant':item.role==='user'?'user':'notice',text:item.text,label,at:item.at,badge:v?'语音':'',batch:v?.batch};
  }
  async function loadHistory(){
    if(!before||active||loading||!scene||scene.isolated||chatJob)return;
    const epoch=scene.epoch;loading=true;
    try{
      const page=await call('sidecar.chat_history',{epoch,before});
      if(disposed||active||scene.epoch!==epoch||scene.isolated||!Array.isArray(page.history))return;
      const items=page.history.map(storedRow);
      const earlier=new Set(items.map(r=>r.id));
      timeline=[...items,...timeline.filter(r=>!earlier.has(r.id))];
      before=page.before;distinguishReports();paint();
    }catch{pop('无法读取消息记录，请重新打开中枢。',1);}
    finally{loading=false;}
  }
  function activateMessage(id) {
    const row = timeline.find(r => r.id === id);
    if(row?.batch&&!active&&!scene?.isolated){if(open!=='mode')toggle('mode');else renderScene();void reviewNotes(0,null,row.batch);}
    else if(row?.person && active && row.call===active.owner){if(open!=='signal')toggle('signal');at(`#people [data-person="${row.person}"] input`)?.select();}
  }
  function line(id, text, addressed = false, transient=false, retained=false) {
    if (/^S\d+$/.test(id) && !names.has(id)) {
      names.set(id, caption(id)); updatePeople(); pop(`已确认${caption(id)} · 可在消息上修改名称`,3,id);
    }
    const person=/^S\d+$/.test(id)?id:null;
    const role=id==='bot'?'assistant':id==='user'||addressed?'user':'notice';
    const now=new Date();
    const row={id:`live-${++serial}`,orderAt:new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,-1).replace("T"," "),text:id==='重叠'?overlapNote:text,role,transient,person,
      call:active?.owner,retained,
      label:id==='bot'?find('#title').textContent:id==='user'?'我':caption(id),
      mention:addressed && discussion,
      badge:addressed||role==='notice'?'语音':'',
      at:new Date().toLocaleTimeString('zh-CN',{hour12:false})};
    timeline.push(row);paint();return row;
  }
  function voiceLine(state,at,id,text) {
    if(Number.isFinite(at) && (state.restored.has(at) || state.voiceRows.has(at))) return;
    const row=line(id,text,true);
    if(Number.isFinite(at)) state.voiceRows.set(at,row);
  }
  const call = async (method,data) => JSON.parse(await bridge.call(method,JSON.stringify(data)) || '{}');
  const live = state => active === state && !disposed && (state.native || !panel.hidden) && marker.isConnected;
  // 卡片显隐会让消息重新折行。阅读旧消息时保留首条可见消息的位置。
  function showCall() {
    const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
    const offset = row => row.getBoundingClientRect().top - history.getBoundingClientRect().top;
    const anchor = !follow && Array.from(history.querySelectorAll('[data-message-id]')).find(row => offset(row) + row.offsetHeight > 0);
    const before = anchor && offset(anchor);
    panel.hidden = signal.hidden = !active || active.native;
    empty.hidden = !!active || !!history.childElementCount;
    if (follow) history.scrollTop = history.scrollHeight;
    else if (anchor) history.scrollTop += offset(anchor) - before;
  }
  function controls() {
    const offline = active.micOnline === false;
    mic.setAttribute('aria-pressed',String(micMuted));
    mic.querySelector('span').textContent = micMuted ? '取消静音' : offline ? '未连接' : '静音';
    find("#mute").textContent = micMuted ? "取消静音" : "静音";
    mic.title = micMuted ? '取消麦克风静音' : '麦克风静音';
    speaker.hidden = active.listenOnly || !!active.ttsDisabled;
    const retry = active.speakerOnline === false;
    speaker.setAttribute('aria-pressed',String(speakerMuted || retry));
    speaker.setAttribute('aria-label',retry ? '重试扬声器' : '扬声器静音');
    speaker.querySelector('span').textContent = retry ? '重试播放' : speakerMuted ? '已静音' : '扬声器';
    speaker.title = retry ? '重新连接系统默认扬声器' : speakerMuted ? '开启扬声器' : '关闭扬声器';
  }
  function renderCall(state) {
    let kind = 'listening', text = discussion ? `聆听中 · ${names.size} 人` : '等待发言';
    if (!state.started) { kind = 'dialing'; text = state.live ? '正在加载本机模型…' : '正在连接…'; }
    else if (state.paused && !micMuted && !speakerMuted) text=state.playbackStatus;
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
    else if (state.playbackStatus) text = state.playbackStatus;
    if (panel.dataset.state !== kind) panel.dataset.state = kind;
    if (status.textContent !== text) status.textContent = text;
  }
  function stop(message = '已挂断', error = false) {
    const state = active;
    if (!state) return;
    clearCaption(state);
    // 未保存的旁听内容只属于本通话，切换模式不是挂断。
    timeline=timeline.filter(row=>!row.transient || row.call!==state.owner);
    marker.removeAttribute("data-in-call");
    active = null; pendingVoice=null; if (!disposed) refresh();
    if (state.live) at('#mode span').textContent=scene?.label || '普通对话';
    if(state.live) void syncLive();
    clearTimeout(state.timer);
    if (!state.remoteEnded) call('sidecar.stop',{owner:state.owner}).then(r=>{if(!active)acceptScene(r.scene);}).catch(()=>{});
    if (open) toggle('');
    micMuted = speakerMuted = false;
    names.clear(); seen.clear(); queue.length = 0; dismiss();
    showCall();
    paint();
    if (!state.native || error) pop(message,error ? 0 : 2,'call-ended');
    if (!disposed && marker.hidden) marker.remove();
  }
  const liveFailures = new Map(Object.entries({
    window:'独立通话窗口未就绪，未启动麦克风', binding:'关联的 Bot 模型已变更，请重新选择或取消关联',
    scene:'通话状态已变更，请重新打开中枢并确认语音设置', preview:'请先结束语音试听', storage:'请重新打开中枢后拨号',
    start:'语音服务启动失败，请重新打开中枢', busy:'上次通话尚未释放资源，请稍后重试',
    metal:'Metal 初始化失败，请关闭其他占用 GPU 的应用后重试', model:'LLaDA3.0-Live 权重加载失败，请在中枢设置中校验模型',
    session:'语音会话初始化失败，请释放可用内存后重试', input:'麦克风输入流已关闭，请检查输入设备和权限',
    context:'语音上下文已满，请重新拨号', metal_runtime:'Metal 推理中断，请释放 GPU 资源后重试',
    inference:'模型推理中断，请重新拨号', worker:'语音引擎意外退出，请重新打开中枢', queue:'通话事件队列已满，请重新拨号',
    dial:'无法连接拨号服务，请重新打开中枢', poll:'与通话服务的连接中断，请检查独立通话窗口', controls:'通话控制请求失败，请检查独立通话窗口',
    ui:'通话界面更新失败，请重新打开中枢'
  }));
  function fail(state, code) {
    if (!live(state)) return;
    const reason = liveFailures.get(code) || '语音服务已中断，请重新打开中枢';
    stop(state.live ? `本机 Live：${reason}` : '通话失败，请检查音频设备、权限和语音模型',true);
  }
  function change(key, value) {
    const state = active;
    if (!state) return;
    if (key === 'mic_muted') { if(pendingVoice) cancelAudio(state,pendingVoice.turn);pendingVoice=null; micMuted = value; state.micRevision++; clearCaption(state); }
    if (key === 'speaker_muted') {
      speakerMuted = value;
      if (value) state.playback = null; // controls 会清空播放器，恢复时不补播静音期间的文字。
      state.playing = false;
      state.playbackStatus = null;
      state.paused = false;
      state.lastOutput = undefined;
    }
    drawLevels(state.levels.fill(0));
    renderCaption(state);
    controls();
    state.changing++;
    call('sidecar.controls',{owner:state.owner,[key]:value}).catch(()=>fail(state,'controls')).finally(()=>state.changing--);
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
    if (state.echo !== frame.aec || state.resyncing !== frame.resyncing) {
      state.echo = frame.aec;
      state.resyncing = frame.resyncing;
      updatePeople();
    }
    const output = !speakerMuted && !state.listenOnly && state.speakerOnline !== false && frame.output > 0;
    const level = output ? frame.output : audible ? frame.input : 0;
    state.levels.push(Math.min(1,Math.sqrt((level || 0) / 250))); state.levels.shift();
    drawLevels(state.levels);
    state.phase = audible ? frame.phase : 0;
    state.playbackStatus = !speakerMuted && !state.listenOnly ? frame.playback_status : null;
    state.ownerStatus = audible && !scene?.isolated ? frame.owner_status : null;
    // 跨过音节间的短暂停顿，避免颜色和读屏状态频繁跳动。
    state.paused = !!state.playbackStatus && frame.paused === true && audible;
    if (state.paused) state.lastOutput = undefined;
    else if (output) state.lastOutput = Date.now();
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
    if (changed && state.native && open==='signal' && !at('#input-device')?.disabled) at('#refresh-devices')?.click();
    if (open === 'signal') at('#device-hint').textContent = state.micOnline
      ? '输入设备已连接。' : '请检查权限或切换设备，系统会自动重试。';
  }
  async function poll(state) {
    if (!live(state)) return;
    try {
      const revision = state.micRevision;
      let event;
      try {
        event = await call('sidecar.poll',{owner:state.owner,...(state.native ? {native_panel:true} : {})});
        state.pollFailures=0;
      } catch {
        // Only the native mirror is safe to poll again. Never retry a dial or a control.
        if (live(state) && state.live && state.native && (state.pollFailures || 0)<2) {
          state.pollFailures=(state.pollFailures || 0)+1;
          state.timer=setTimeout(()=>poll(state),150*state.pollFailures);
          return;
        }
        return fail(state,'poll');
      }
      if (!live(state)) return;
      acceptScene(event.scene);
      if (event.kind === 'error' || event.kind === 'idle') {
        if(state.live && event.kind === 'error') return fail(state,event.live_error);
        if (event.kind === 'idle') { discussion = false; at('#mode span').textContent = '普通对话'; at('.dot').style.background = ''; }
        return stop(event.text,event.kind === 'error');
      }
      if(state.live && (event.kind || !state.nextSync || Date.now()>=state.nextSync)) {
        state.nextSync=Date.now()+110;void syncLive();
      }
      if(state.native){
        if(event.kind==='report_reply' && event.epoch===scene?.epoch && !scene.isolated) reportLine(event.text,event.reply_id);
        if(event.kind==='ended') {state.remoteEnded=true;return state.live && event.failed ? fail(state,event.live_error) : stop('通话已结束');}
        if(Number.isFinite(event.elapsed_ms)) state.started=Date.now()-event.elapsed_ms;
        if(!state.changing && revision===state.micRevision && typeof event.mic_muted==='boolean' && micMuted!==event.mic_muted){micMuted=event.mic_muted;state.micRevision++;clearCaption(state);controls();}
        if(!state.changing && typeof event.speaker_muted==='boolean' && speakerMuted!==event.speaker_muted){speakerMuted=event.speaker_muted;controls();}
        if(event.kind==='voice_unsent' && event.epoch===scene?.epoch && !scene?.isolated){
          const row=state.voiceRows.get(event.at);
          if(row){ row.badge='语音 · 未发送';paint(); }
        }
        if(event.kind==='voice_turn' && event.epoch===scene?.epoch && event.turn>state.seenTurn){
          if(!event.isolated && !scene?.isolated && !state.listenOnly && Number.isFinite(event.at) && event.text)
            voiceLine(state,event.at,'me',event.text);
          state.seenTurn=event.turn;
          if(!chatJob || (chatJob.turn && chatJob.turn < event.turn)){
            if(chatJob?.row && !chatJob.expired) setBody(chatJob.row,'已停止');
            clearTimeout(chatTimer);
            chatJob={voice:state,turn:event.turn,epoch:event.epoch,isolated:!!event.isolated,nativeSpeech:true,
              row:line('bot','正在回答…',false,!!event.isolated)};
            refresh(); void watch(chatJob);
          }
        }
      }
      if (event.kind === 'ready' && !state.started) state.started = Date.now();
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
      if (event.kind === 'transcript' && audible && (event.epoch == null || event.epoch === scene?.epoch)) {
        state.draft = '';
        state.rows = event.rows.map(([id,text]) => [id, id === '重叠' ? overlapNote : text]);
        state.showUntil = Date.now() + 3500;
        for (const [id,text] of state.rows) {
          if(!/^S\d+$/.test(id)) continue;
          const suggested=event.recognized?.[id];
          if(state.identity && typeof suggested==='string' && suggested && !state.manual.has(id) && !state.recognized.has(id)) {
            state.recognized.add(id);names.set(id,suggested);
            const old=at(`#people [data-person="${id}"]`);
            if(old && !old.contains(pluginRoot.activeElement)) old.parentElement.remove();
            changeLabel(id,suggested);
            updatePeople();
          }
          state.examples.set(id,text.slice(0,42));
          const example=at(`#people [data-person="${id}"] + p`);if(example)example.textContent=state.examples.get(id);
        }
        for (const [i,[id,text]] of state.rows.entries()) {
          // 重连时最后一行可能已作为本次通话的语音输入从会话载入。
          if(event.addressed && i===state.rows.length-1 && !scene?.isolated && !discussion && !state.listenOnly) {
            voiceLine(state,event.at,id,text);
            continue;
          }
          const retained=event.recorded?.[i]||false;
          line(id,text,event.addressed && i===state.rows.length-1,!!scene?.isolated && !retained,retained);

        }
      }
      // 最终事件和下一句预览可同时到达，后者优先。空预览只清草稿。
      if (audible && typeof event.partial === 'string') {
        state.draft = event.partial;
        if (state.draft) state.showUntil = 0;
      }
      if (!state.native && event.kind === 'command' && audible && !state.listenOnly && !discussion) {
        if (event.action === 'hangup') return stop();
        if (event.action === 'mute') change('mic_muted',true);
        if (event.action === 'silent' || event.action === 'resume') change('speaker_muted',event.action === 'silent');
        if (event.action === 'stop') { state.playback = null; pop('已停止播报'); }
      }
      if (!state.native && event.kind === 'input' && !state.listenOnly) {
        if (audible) void submit(event.text,state,event.turn,event);
        else cancelAudio(state,event.turn);
      }
      audio(state,event.audio,audible);
      renderCaption(state);
      if (live(state)) state.timer = setTimeout(()=>poll(state),state.native ? 90 : 35);
    } catch { fail(state,'ui'); }
  }
  async function start(existing=null,useLive=existing?.live===true,shareLive=false) {
    if (active || disposed) return;
    const ended = queue.findIndex(item => item.key === 'call-ended');
    if (ended !== -1) queue.splice(ended,1);
    if (current?.key === 'call-ended') dismiss();
    toggle('');
    const state = {examples:new Map(), saved:new Set(), recognized:new Set(), manual:new Set(), micRevision:0, changing:0, listenOnly:!marker.model, owner:crypto.randomUUID(), levels:[0,0,0,0,0]};
    state.native=desktopCall;
    state.live=useLive;
    if(useLive) state.listenOnly=false;
    state.restored=existing?.restored || new Set();
    state.voiceRows=new Map();
    state.seenTurn=existing ? existing.seenTurn || 0 : 0;
    active = state;
    marker.setAttribute("data-in-call", "");
    paint();
    find('#call-mode').textContent = state.listenOnly ? '仅本地转写' : discussion ? '多人讨论 · 按需回答' : '语音通话';
    elapsed.textContent = '00:00';
    drawLevels(state.levels);
    showCall(); controls(); renderCaption(state); refresh();
    // 在用户点击时恢复输入焦点，轮询不抢焦点。
    if (!existing) input.focus?.();
    try {
      const result = existing || await call(state.native?'sidecar.dial':'sidecar.start',{
        owner:state.owner,discussion:discussion&&!scene,listen_only:state.listenOnly,speaker_muted:speakerMuted,
        ...(useLive ? {live:true,epoch:scene?.epoch,share_live:shareLive} : {}),
        model:marker.model,...(state.native ? {name:find('#title').textContent,effort:marker.effort||'medium'} : {})});
      if (state.live && result.live_error) {
        state.remoteEnded=true;
        return fail(state,result.live_error);
      }
      if(typeof result.live==='boolean') state.live=result.live;
      if(live(state) && state.live && !state.native) {speakerMuted=!!result.speaker_muted;controls();}
      if(state.native && result.owner) state.owner=result.owner;
      if (live(state) && state.native) {
        micMuted=!!result.mic_muted;
        speakerMuted=!!result.speaker_muted;
        if (typeof result.listen_only==='boolean') state.listenOnly=result.listen_only;
        if (Number.isFinite(result.elapsed_ms)) state.started=Date.now()-result.elapsed_ms;
        controls();
      }
      if(live(state)) {state.identity=result.identity===true; acceptScene(result.scene);}
      if (result.missing) {
        if (live(state)) { stop(state.live ? '请在中枢设置中准备 LLaDA3.0-Live 和 Qwen3-ASR' : '请先准备 Qwen3-ASR 1.7B，多人讨论还需分声资源',true); openSettings(); }
        return;
      }
      if (result.listen_only && live(state)) { state.listenOnly=true; find('#call-mode').textContent='仅本地转写'; controls(); }
      if (!live(state)) { if(!state.native || !disposed) await call('sidecar.stop',{owner:state.owner}); return; }
      poll(state);
    } catch { fail(state,'dial'); }
  }
  function toggleVoice() {
    if (active?.native) return;
    if (active) return stop();
    if(liveAvailable && !scene?.isolated && !discussion) return toggle('dial');
    void start();
  }
  const releases = [() => messages.close()];
  proxy.setAttribute('data-star-block','true');
  proxy.style.minHeight = '0';
  function visibilityMode() {
    const inBackground = marker.hidden && !!active;
    const mini = inBackground && !active.native;
    if (inBackground && open) toggle('');
    find('#workspace').hidden = inBackground;
    proxy.style.display = inBackground && active.native ? 'none' : '';
    find('#mini').hidden = !mini;
    proxy.style.flex = mini ? '0 0 auto' : '1 1 0%';
    if (!inBackground) { void syncReports(); void acknowledge(); }
  }
  marker.addEventListener('local-bot:visibility',visibilityMode);
  releases.push(()=>{
    marker.removeEventListener('local-bot:visibility',visibilityMode);
  });
  find('#return').onclick = () => marker.dispatchEvent(new Event('local-bot:return'));
  find('#mute').onclick = () => mic.click();
  find('#end').onclick = () => stop();
  proxy.style.flex = '1 1 0%';
  const rename = () => {
    let name;
    try { name = localStorage.getItem('tiangong-local-bot-display-name')?.trim(); } catch {}
    find('#call-name').textContent = find('#title').textContent = name && name.length <= 32 ? name : '天工·中枢';
  };
  rename();
  for (const key of ['storage','tiangong:local-bot-display-name']) {
    window.addEventListener(key,rename); releases.push(()=>window.removeEventListener(key,rename));
  }
  let chatJob = null, chatTimer, connected = false, failed = false, usage;
  let attention = {}, reading = false, attentionTimer;
  let managerAvailable = false, managerAttached = false, managerTools = [];
  function managerStatus() {
    if (!managerAttached) return managerAvailable
      ? '宿主已提供 Core Manager，将在下一轮私人对话接入。'
      : '宿主未提供 Core Manager，当前仅跟踪本次对话。';
    const enabled = [];
    if (managerTools.includes('dispatch_work')) enabled.push('申请派工');
    if (managerTools.includes('work')) enabled.push('查询工作及历史工作区');
    if (managerTools.includes('control')) enabled.push('控制工作（打开、取消或继续普通会话）');
    return enabled.length ? `已接入 Core Manager，可用操作：${enabled.join('、')}。`
      : '已接入 Core Manager，当前未开放后台派工、查询或控制。';
  }
  function updateManager(view) {
    const previous = managerStatus();
    managerAvailable = view.manager_available === true;
    managerAttached = view.manager_attached === true;
    managerTools = Array.isArray(view.manager_tools) ? view.manager_tools : [];
    if (open === 'tasks' && previous !== managerStatus()) renderDetails();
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
    void syncReports();
    marker.dispatchEvent(new CustomEvent('local-bot:attention',{detail:next}));
    jump.hidden = !!scene?.isolated || !next.unread;
    jump.textContent = `${next.unread} 条未读 ↓`;
    if (wasBusy !== !!next.maintenance) refresh();
    if (open === "tasks" && (changed || wasBusy !== !!next.maintenance)) renderDetails();
    if (!scene?.isolated && changed && next.unread && next.notice && next.notice !== '有新回复' && !['任务完成','任务出错','任务受阻'].includes(next.notice)) pop(next.notice, 1, `attention-${next.revision}`);
    void acknowledge();
  }
  async function acknowledge() {
    if (missingReports() || scene?.isolated || marker.hidden || reading || disposed || !connected || !attention.unread || document.hidden || !document.hasFocus() || !marker.isConnected || chatJob || open || history.scrollHeight - history.scrollTop - history.clientHeight >= 48) return;
    reading = true;
    try { showAttention(await call('sidecar.chat_read',{revision:attention.revision})); }
    catch { /* 保留未读，下次进入前台重试 */ }
    finally { reading = false; }
  }
  jump.onclick = () => { history.scrollTop = history.scrollHeight; void acknowledge(); };
  async function checkAttention() {
    if (disposed) return;
    try {
      if(connected && !active && !document.hidden) void syncLive();
      if (connected && !chatJob && !document.hidden) showAttention(await call('sidecar.chat_attention',{}));
    } catch { /* 临时断连不重置未读 */ }
    if (!disposed) attentionTimer = setTimeout(checkAttention, attention.maintenance ? 750 : active ? 1200 : 5000);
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
  let models = [], saving = false, settingsRevision = 0;
  const input = BotInput.mount(find('#input'),{
    marker, saveSettings, refreshModels:refreshCatalog, send:submit, stop:cancel, voice:toggleVoice, notify:pop, refresh,
    ui:typeof starsUI === 'undefined' ? undefined : starsUI,
    back:() => back(),
  });
  function refresh() {
    if (disposed) return;
    if (active) renderCall(active);
    input.update({liveAvailable,isolated:!!scene?.isolated, busy:!!chatJob || !!attention.maintenance, connected, talking:!!active, usage, models, saving,
      status:saving ? "保存中" : attention.maintenance ? "整理上下文中" : failed ? '连接失败，请重新打开' : !connected ? '连接中' : !marker.model && !liveAvailable ? "仅转写" : undefined,
    });
  }
  function applyModel(view) {
    if (Array.isArray(view.models)) models = view.models;
    marker.model = view.selected_model || (view.missing_model ? '' : view.default_model || '');
    marker.effort = view.effort || 'medium';
  }
  async function saveSettings(model,effort) {
    if (disposed || saving || !connected || chatJob || active || scene?.isolated || attention.maintenance) return;
    const revision = ++settingsRevision;
    saving = true; refresh();
    try {
      const result = await call('sidecar.chat_save_settings',{model,effort});
      if (!disposed && revision === settingsRevision) {
        if (!result.selected_model) throw Error('missing model');
        applyModel(result);
      }
    } catch {
      if (!disposed) pop('未保存，已恢复原选择。请检查模型是否可用。',1);
    } finally {
      saving = false; refresh();
    }
  }
  // 只接受变更通知，模型和强度必须从本插件的侧车读取。
  async function refreshCatalog() {
    const revision = settingsRevision;
    try {
      const view = await call('sidecar.chat_settings', {});
      if (!disposed && revision === settingsRevision && Array.isArray(view.models)) {
        models = view.models;
        refresh();
      }
    } catch { if (!disposed) pop('模型列表刷新失败',1); }
  }
  async function reloadSettings() {
    const revision = ++settingsRevision;
    try {
      const view = await call('sidecar.chat_settings',{});
      if (!disposed && revision === settingsRevision) { applyModel(view); refresh(); }
    } catch { pop('设置读取失败，请重新打开中枢',1); }
  }
  window.addEventListener('tiangong:local-bot-settings', reloadSettings);
  releases.push(()=>window.removeEventListener('tiangong:local-bot-settings',reloadSettings));

  // 主线没有插件设置导航 API；限定为同一工作台的设置入口和本插件的 Radix 页签。
  let stopNavigation;
  function openSettings() {
    toggle('');
    stopNavigation?.();
    const buttons = marker.closest('[data-workbench-body]')?.querySelectorAll(':scope > aside button:not(:disabled)') || [];
    const targets = Array.from(buttons).filter(el=>el.textContent.trim()==='设置');
    const help = () => pop('请从侧栏打开「设置 → 天工·中枢」',1);
    if (targets.length !== 1) return help();
    const select = () => {
      const tabs = document.querySelectorAll('[role="tablist"] [role="tab"][id$="-trigger-plugin:local-bot"]');
      if (tabs.length !== 1) return;
      const tab = tabs[0];
      stopNavigation();
      tab.focus(); // Radix 自动激活聚焦的页签
    };
    const observer = new MutationObserver(select);
    const timeout = setTimeout(()=>{ stopNavigation(); help(); },3000);
    stopNavigation = () => { clearTimeout(timeout); observer.disconnect(); };
    observer.observe(document.body,{childList:true,subtree:true});
    targets[0].click();
    select();
  }
  at('#settings').onclick = openSettings;
  releases.push(()=>stopNavigation?.());
  async function interruptJob(job,state){
    const next=pendingVoice;
    if(job.interrupting || job.cancel || !job.turn || next?.state!==state || next.event.replaces!==job.turn || next.epoch!==scene?.epoch) return;
    job.interrupting=true;
    try {
      const result=await call('sidecar.chat_cancel',{turn:job.turn,barge:true,owner:state.owner,epoch:next.epoch,audio_turn:next.turn});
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
      if (job.expired || (job.isolated && job.epoch!==scene?.epoch)) {
        endExpiredReply(job);
        if (view.busy) { chatTimer=setTimeout(()=>watch(job),85); return; }
        chatJob=null;refresh();resumeVoice();return;
      }
      job.received = !!view.text;
      const stopped = job.cancel || view.cancelled;
      updateManager(view);
      showAttention(view.attention);
      const pending = view.attention?.compressing ? "正在整理上下文…" : view.using_tools ? '正在处理后台工作…' : '正在回答…';
      setBody(job.row,stopped ? '已停止' : view.failed ? '回答失败，请检查模型配置和网络' : view.text || (view.busy ? pending : '未收到正文'), !!view.busy && !stopped && !view.failed);
      // 原生引擎在当前通话内处理最终回答；前端不取消、不重复发送正文。
      job.privateContext=!!view.private_context;
      if (!job.nativeSpeech) {
        if (job.privateContext) stopSpeech(job);
        else updateSpeech(job,view);
      }
      if (view.usage && !job.isolated) usage = view.usage;
      if (view.busy) { refresh(); chatTimer = setTimeout(()=>watch(job),85); return; }
      if (view.tool_failed) pop("部分工具未完成，请检查授权或重试",1);
      if (view.attention?.compression) pop(`上下文：${view.attention.compression}`,2);
    } catch {
      if (disposed || chatJob!==job) return;
      stopSpeech(job);
      if (job.expired) endExpiredReply(job);
      else setBody(job.row,'连接已中断，请重新打开对话查看结果');
    }
    if (!disposed && job === chatJob) { chatJob = null; refresh(); void acknowledge();resumeVoice(); }
  }
  function resumeVoice(){
    const next=pendingVoice; pendingVoice=null;
    if(!next || !live(next.state) || next.epoch!==scene?.epoch || next.revision!==next.state.micRevision || micMuted) return;
    void submit(next.text,next.state,next.turn,next.event);
  }
  async function submit(text,state,turn,event={}) {
    if (saving || !marker.model || disposed || !marker.isConnected || (state && !live(state))) return false;
    if(state && event.epoch && event.epoch!==scene?.epoch){cancelAudio(state,turn);return false;}
    if (attention.maintenance) { if(state)cancelAudio(state,turn);pop("正在整理上下文，请稍后发送",1); return false; }
    if (chatJob) {
      if (state) {
        if (event.epoch && event.epoch===scene?.epoch && chatJob.voice===state && !chatJob.privateContext && Number.isSafeInteger(event.replaces) && (!chatJob.turn || event.replaces===chatJob.turn)) {
          // 只接续同一通话中最新的有效定稿，不触及独立后台任务。
          pendingVoice={state,turn,text,event,epoch:event.epoch,revision:state.micRevision};
          void interruptJob(chatJob,state);
        } else {pop('上一轮还在回答，本次发言仅转写',1);cancelAudio(state,turn);}
      }
      return false;
    }
    const job = {voice:event.share_notes || active?.live ? null : state || active,audioTurn:turn,spoken:'',epoch:scene?.epoch,isolated:!!scene?.isolated};
    if (job.voice && !job.voice.listenOnly && job.voice.speakerOnline !== false && !speakerMuted) {
      if (job.voice.playback) stopSpeech(job.voice.playback);
      job.voice.playback = job;
    }
    if (!job.isolated) usage = {total:usage?.total};
    chatJob = job; refresh();
    try {
      // 先提交给独立 Core，文字不依赖音频设备、播报队列或通话是否仍在线。
      const wantsSpeech = job.voice?.playback === job && !job.voice.ttsDisabled;
      const result = await call('sidecar.chat_send',{text,...(liveAvailable ? {single_live:true}:{}),model:marker.model,effort:marker.effort || 'medium',
        ...(scene ? {epoch:scene.epoch}:{}),
        ...(state && event.epoch ? {spoken:true,voice_owner:state.owner,audio_turn:turn,epoch:event.epoch} : {}),
        ...(event.share_review ? {share_review:true,epoch:event.epoch} : {}),
        ...(event.share_notes ? {share_notes:true,batch:event.batch||undefined,confirmed:true,voice_owner:active?.owner,epoch:event.epoch} : {}),
        ...(wantsSpeech ? {native_speech:true,voice_owner:job.voice.owner,audio_turn:turn} : {})});
      job.isolated = result.isolated ?? job.isolated;
      job.epoch = result.scene?.epoch ?? job.epoch;
      acceptScene(result.scene);
      if (result.local) {
        if (result.report_reply) {
          if(!disposed && !scene?.isolated && result.scene?.epoch===scene?.epoch) {
            if (!state) line('user',text);
            reportLine(result.local,result.reply_id);
          }
        } else if (!state && !disposed) {line('user',text,false,true);line('bot',result.local,false,true);}
        chatJob=null;refresh();resumeVoice();return true;
      }
      job.nativeSpeech = !!result.native_speech || !wantsSpeech;
      job.turn = result.turn;
      if (active?.native) active.seenTurn=Math.max(active.seenTurn,job.turn);
      if (disposed) return true;
      if (job.cancel) void cancel();
      else if(pendingVoice?.state===job.voice && job.voice)void interruptJob(job,job.voice);
      if (!state) line('user',text,false,job.isolated);
      job.row = line('bot','正在回答…',false,job.isolated);
      void watch(job);
      return true;
    } catch {
      stopSpeech(job);
      if(state && live(state)) {
        cancelAudio(state,turn);
        const row=state.voiceRows.get(event.at);
        if(row && !job.isolated){row.badge='语音 · 未发送';paint();}
      }
      if (!disposed) { chatJob = null; refresh(); if(!job.cancel) pop('发送失败，请检查模型或当前状态',0);resumeVoice(); }
      return false;
    }
  }
  refresh();
  call('sidecar.chat_open',{}).then(view=>{
    if (disposed) return;
    acceptScene(view.scene); usage = view.usage; connected = true; updateManager(view);
    applyModel(view);
    desktopCall=view.desktop_call===true;
    liveAvailable=view.live_available===true;
    if(liveAvailable && !scene?.isolated) {at("#mode").disabled=true;at("#mode").title="单人通话";}
    if (liveAvailable && !marker.model) pop("实时语音可用，文字对话请先选择模型", 1);
    else if (view.model_unavailable) pop("天工模型服务不可用，当前仅本地转写", 1);
    else if (view.missing_model) pop("原模型已不可用，请在中枢设置中重新选择。当前仅本地转写", 1);
    else if (!marker.model) pop("请在「设置 → 天工·中枢」选择对话模型", 1);

    timeline = view.history.map(storedRow);
    if(liveAvailable) void syncLive();
    distinguishReports();
    if (view.reports_saved) reportHead=view.attention?.report_id;
    briefingHead=view.attention?.briefing_id;
    before = view.before;
    paint();
    showAttention(view.attention);
    if (view.call?.native_panel) {
      const restored=new Set(view.history.filter(item=>(item.role==='user'||item.role==='report-question'||item.voice?.unsent) && item.voice?.call_id && item.voice.call_id===view.call.call_id).map(item=>item.voice.ms));
      void start({...view.call,seenTurn:view.turn||0,restored});
    }
    if (view.busy && !view.attention?.maintenance) {
      chatJob = {turn:view.turn,nativeSpeech:true,voice:active?.live ? null : active,epoch:scene?.epoch,isolated:!!view.isolated,received:!!view.text,row:line('bot',view.text || '正在回答…',false,!!view.isolated)};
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
  function visibility() { if (document.hidden && !active?.native) stop('窗口已隐藏，通话已结束'); }
  document.addEventListener('visibilitychange',visibility);
  registerCleanup(()=>{
    disposed = true;
    if (active?.native) { clearTimeout(active.timer); active=null; }
    else stop();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange',visibility);
    document.removeEventListener('pointerdown',outside,true);
    document.removeEventListener('keydown',escape,true);
    for (const release of releases) release();
  });
})();
