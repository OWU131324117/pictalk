(() => {
  'use strict';

  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const aiStatus = document.getElementById('ai-status');
  const dialogRoot = document.getElementById('dialog-root');
  const STORAGE_ID = 'pictalk.clientId';
  const DAY = 24 * 60 * 60 * 1000;
  let toastTimer;
  let dbPromise;

  function readClientId() {
    try {
      let id = localStorage.getItem(STORAGE_ID);
      if (!id) { id = crypto.randomUUID ? crypto.randomUUID() : `pt-${Date.now()}-${Math.random().toString(16).slice(2)}`; localStorage.setItem(STORAGE_ID, id); }
      return id;
    } catch (_error) { return `pt-${Math.random().toString(16).slice(2)}`; }
  }
  const clientId = readClientId();
  const socket = io({ auth: { clientId }, autoConnect: true });
  const state = {
    screen: 'home', mode: 'game', room: null, roomMessages: [], gamePreview: null,
    currentGameItem: null, currentGameRole: null, lastResult: null, gameRetry: null,
    chatPreview: null, chatRetry: null, chatSources: {}, revealed: {}, reactions: {},
    solo: null, soloResult: null, soloStreak: 0, soloAttempts: 0, difficulty: 'normal',
    aiRole: 'image', aiHistory: [], aiPreview: null, aiThinking: false, aiDraft: '', gameGuessDraft: '',
    openAIReady: false, reportDetail: null, reports: [], queryRoom: new URLSearchParams(location.search).get('room') || ''
  };

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }
  function validImage(value) { return typeof value === 'string' && value.startsWith('data:image/') ? value : ''; }
  function img(value, className, alt) {
    const url = validImage(value);
    return url ? `<img class="${className}" src="${url}" alt="${esc(alt || 'AIイラスト')}" loading="lazy">` : '';
  }
  function uid() { return crypto.randomUUID ? crypto.randomUUID() : `p-${Date.now()}-${Math.random().toString(16).slice(2)}`; }
  function showToast(message) {
    toastEl.textContent = message; toastEl.classList.add('visible');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('visible'), 3600);
  }
  function apiHeaders() { return { 'Content-Type': 'application/json', 'X-Client-Id': clientId }; }
  async function api(path, body) {
    const response = await fetch(path, { method: 'POST', headers: apiHeaders(), body: JSON.stringify(body) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json.error || '通信に失敗しました。');
    return json;
  }
  function goHome() {
    if (state.room) { showToast('ルームから退出しました。'); socket.disconnect(); socket.connect(); }
    state.screen = 'home'; state.room = null; state.roomMessages = []; state.gamePreview = null; state.currentGameItem = null; state.chatPreview = null; state.chatRetry = null;
    state.aiHistory = []; state.aiPreview = null; state.aiDraft = ''; state.aiThinking = false;
    state.soloStreak = 0; state.soloAttempts = 0;
    state.queryRoom = ''; history.replaceState({}, '', '/'); render();
  }
  function titleBar(title, subtitle) {
    return `<div class="page-heading"><button class="back-button" data-action="home" aria-label="戻る">←</button><div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div></div>`;
  }
  function homeTemplate() {
    return `<section class="hero">
      <div class="hero-copy"><span class="eyebrow"><span>✦</span> DRAW A NEW CONNECTION</span>
        <h1>言葉が絵になる、<br><span>会話が変わる。</span></h1>
        <p>いつものひとことを、AIがイラストに。<br>絵を見て想像する、新しい会話を楽しもう。</p>
      </div>
      <div class="hero-art" aria-hidden="true"><div class="art-orbit"></div><div class="art-card one"><span>☁️</span></div><div class="art-card two"><span>🌷</span></div><b class="art-spark s1">✦</b><b class="art-spark s2">✧</b></div>
    </section>
    <div class="section-heading"><div><h2>どの遊び方にする？</h2><p>気分に合わせてモードを選んでください</p></div><p>アカウント登録なしですぐ遊べます</p></div>
    <section class="mode-grid">
      <button class="mode-card recommended" data-action="solo-setup"><span class="mode-icon blue">🎨</span><span><h3>ひとりでゲーム <i class="tag">おすすめ</i></h3><p>AIのイラストを見て、お題を当てよう。難易度を選んで気軽に挑戦。</p></span><b class="arrow">↗</b></button>
      <button class="mode-card" data-action="create-setup" data-mode="game"><span class="mode-icon pink">🫶</span><span><h3>ふたりでゲーム</h3><p>交互にお題を出して、AIイラストから相手の言葉を当てよう。</p></span><b class="arrow">↗</b></button>
      <button class="mode-card" data-action="ai-setup"><span class="mode-icon yellow">🤖</span><span><h3>AIとチャット</h3><p>文章かイラストか、好きな伝え方を選んでAIと会話。</p></span><b class="arrow">↗</b></button>
      <button class="mode-card" data-action="create-setup" data-mode="chat"><span class="mode-icon mint">💬</span><span><h3>ふたりでチャット</h3><p>文章担当とイラスト担当に分かれて、いつもの会話を楽しもう。</p></span><b class="arrow">↗</b></button>
    </section>
    <div class="home-note"><span class="note-icon">🔒</span><span>ルーム内の会話は終了時に破棄されます。振り返りはふたりが同意した場合だけ、それぞれのブラウザーに7日間保存されます。</span></div>
    ${!state.openAIReady ? `<div class="callout pink" style="margin-top:12px">AI機能はサーバーの管理者がOpenAI APIキーを設定すると利用できます。ルームと画面は先に確認できます。</div>` : ''}`;
  }

  function soloSetupTemplate() {
    return `${titleBar('ひとりでゲーム', 'AIイラストから元のお題を想像しよう')}
      <section class="panel narrow"><div class="eyebrow">SOLO CHALLENGE</div><h2 style="margin:14px 0 7px">どの難易度で遊ぶ？</h2><p class="helper" style="margin:0 0 19px">イラストを見て答えを入力すると、AIが伝わった要素を採点します。</p>
        <div class="choice-row">
          <label class="choice"><input type="radio" name="difficulty" value="easy" ${state.difficulty === 'easy' ? 'checked' : ''}><span><b>かんたん ☁️</b><small>日常のシンプルなお題</small></span></label>
          <label class="choice"><input type="radio" name="difficulty" value="normal" ${state.difficulty === 'normal' ? 'checked' : ''}><span><b>ふつう 🌷</b><small>情景や気持ちを想像</small></span></label>
          <label class="choice"><input type="radio" name="difficulty" value="hard" ${state.difficulty === 'hard' ? 'checked' : ''}><span><b>むずかしい ✨</b><small>細かな要素まで読み解く</small></span></label>
        </div>
        <button class="button primary full" data-action="solo-start">イラストを作って始める <span>→</span></button>
        <p class="helper">画像生成はブラウザーごとに1日15回まで。1ラウンドにつき再生成は1回です。</p>
      </section>`;
  }

  function roomSetupTemplate(joining = false) {
    const mode = state.mode === 'chat' ? 'chat' : 'game';
    const modeName = mode === 'game' ? 'ふたりでゲーム' : 'ふたりでチャット';
    return `${titleBar(joining ? '招待ルームに参加' : modeName, joining ? '招待コードを入力して合流します' : 'ルームを作って、友だちを招待しよう')}
      <section class="panel narrow">
        ${joining ? `<form data-form="join"><label class="field"><span class="field-label">招待コード</span><input name="code" maxlength="6" autocomplete="off" placeholder="例：A3F82C" value="${esc(state.queryRoom)}" required></label><label class="field"><span class="field-label">ニックネーム</span><input name="name" maxlength="20" placeholder="呼ばれたい名前" required></label><div class="choice-row"><label class="choice"><input type="radio" name="preference" value="image"><span><b>イラストで話したい</b></span></label><label class="choice"><input type="radio" name="preference" value="text"><span><b>文章で話したい</b></span></label><label class="choice"><input type="radio" name="preference" value="either" checked><span><b>どちらでもOK</b></span></label></div><button class="button primary full">ルームに参加する →</button></form>` : `<form data-form="create"><input type="hidden" name="mode" value="${mode}"><label class="field"><span class="field-label">ニックネーム</span><input name="name" maxlength="20" placeholder="呼ばれたい名前" required></label>${mode === 'chat' ? `<div class="field"><span class="field-label">希望する役割</span><div class="choice-row"><label class="choice"><input type="radio" name="preference" value="image"><span><b>🖼 イラスト担当</b><small>文章を絵にして送る</small></span></label><label class="choice"><input type="radio" name="preference" value="text"><span><b>✍️ 文章担当</b><small>言葉で相手に伝える</small></span></label><label class="choice"><input type="radio" name="preference" value="either" checked><span><b>🎲 どちらでも</b><small>希望を合わせて決定</small></span></label></div></div>` : `<div class="callout">お題を出す人と当てる人が交互に入れ替わります。最初はルーム作成者がお題を出します。</div>`}<button class="button primary full" style="margin-top:17px">招待ルームを作る →</button></form>`}
        <p class="helper">${mode === 'chat' ? '役割の希望が重なった場合はランダムに決まります。会話中はお互いの同意で交換できます。' : '招待リンクを相手に共有してください。ルームは進行中のみ一時的に保持されます。'}</p>
        ${!joining ? `<button class="button outline small" data-action="join-setup">招待コードから参加する</button>` : ''}
      </section>`;
  }

  function playerList() {
    const players = state.room?.players || [];
    return `<div class="player-list">${players.map((player, index) => `<div class="player-chip"><span class="avatar ${index ? 'pink' : ''}">${index ? '🌷' : '☁️'}</span><b>${esc(player.name)}</b>${state.room?.mode === 'game' && players.length === 2 ? `<span class="role-badge">${player.points || 0} pts · 🔥 ${player.streak || 0}</span>` : player.role ? `<span class="role-badge">${player.role === 'image' ? '🎨 イラスト担当' : '✍️ 文章担当'}</span>` : ''}</div>`).join('')}${players.length < 2 ? `<div class="player-chip"><span class="avatar">＋</span><span>相手を待っています…</span></div>` : ''}</div>`;
  }
  function inviteBlock() {
    const url = `${location.origin}/?room=${encodeURIComponent(state.room?.code || '')}`;
    return `<div class="room-code">招待コード <b>${esc(state.room?.code || '')}</b><button class="button soft small" style="margin-top:8px" data-action="copy-invite" data-url="${esc(url)}">リンクをコピー</button></div>`;
  }
  function consentBlock() {
    if (state.room?.phase === 'ended') return '';
    const alreadyAgreed = (state.room?.recapConsents || []).includes(socket.id);
    const waiting = state.room?.phase === 'ending' || state.room?.recapConsents?.length;
    return `<div class="consent-box"><h3>遊びを終えて振り返る</h3><p>ふたりが同意すると、AIが会話を分析します。振り返りは各自のブラウザーに7日間保存されます。片方でも同意しない場合は保存されません。</p><div class="button-row"><button class="button primary small" data-action="consent" ${alreadyAgreed || state.room?.phase === 'generating' || state.room?.phase === 'scoring' || state.chatLoading ? 'disabled' : ''}>${alreadyAgreed ? '同意済み' : '同意して終了する'}</button><button class="button outline small" data-action="decline">保存せず終了</button></div>${waiting ? `<p style="margin-top:9px">${alreadyAgreed ? '相手の同意を待っています…' : '相手が振り返りに同意しました。あなたの選択を待っています…'}</p>` : ''}</div>`;
  }
  function gameStage() {
    const room = state.room;
    if (!room || room.players.length < 2) return `<div class="stage"><div class="stage-icon">🫧</div><h2>相手を待っています</h2><p>招待リンクを送ると、ふたりでゲームを始められます。</p>${inviteBlock()}</div>`;
    if (room.phase === 'generating' || room.phase === 'scoring') return `<div class="stage"><div class="spinner"></div><h2>${room.phase === 'generating' ? 'イラストを準備中…' : '伝わり方を採点中…'}</h2><p>少しだけ待ってね。</p></div>`;
    let content = '';
    if (state.gamePreview && room.phase === 'preview') {
      content = `<div class="stage"><div class="turn-badge">ROUND ${room.round} · 送信前プレビュー</div><h2>このイラストで出題する？</h2><p>お題は相手に表示されません。画像を確認してから送信できます。</p>${img(state.gamePreview.image, 'preview-image', '送信前のイラストプレビュー')}<div class="callout">あなたのお題：<strong>${esc(state.gamePreview.source)}</strong></div><div class="button-row" style="justify-content:center;margin-top:14px"><button class="button soft" data-action="game-regenerate" ${state.gamePreview.regenerated ? 'disabled' : ''}>⟳ もう一度つくる</button><button class="button outline" data-action="game-cancel">取り消す</button><button class="button primary" data-action="game-send">この絵を送る →</button></div></div>`;
    } else if (room.phase === 'preview') {
      content = `<div class="stage"><div class="stage-icon">🖼️</div><h2>出題者がイラストを確認中</h2><p>送信されるまで少し待ってね。</p></div>`;
    } else if (state.currentGameRole === 'guesser' && room.phase === 'guess' && state.currentGameItem) {
      content = `<div class="stage"><div class="turn-badge">ROUND ${room.round} · 絵から想像しよう</div><h2>${esc(state.currentGameItem.author)}さんのお題</h2>${img(state.currentGameItem.image, 'guess-image', '相手から届いたイラスト')}<form data-form="guess"><label class="field"><span class="field-label">元の文章は何だと思う？</span><input name="answer" maxlength="${600}" placeholder="思いついたことを自由に書いてね" value="${esc(state.gameGuessDraft)}" required></label><button class="button pink full">答えを送る ✨</button></form></div>`;
    } else if (room.phase === 'guess') {
      content = `<div class="stage"><div class="stage-icon">💌</div><h2>相手が回答中…</h2><p>どんな言葉が浮かぶか待ってみよう。</p>${state.currentGameItem?.image ? img(state.currentGameItem.image, 'preview-image', '送信したイラスト') : ''}</div>`;
    } else if (room.phase === 'ending') {
      content = `<div class="stage"><div class="stage-icon">🫧</div><h2>ゲームを終了しています</h2><p>振り返りを保存するか、相手の選択を待っています。</p></div>`;
    } else if (room.phase === 'prompt' && room.turnId === socket.id) {
      content = `<div class="stage"><div class="turn-badge">ROUND ${room.round} · あなたの番</div><h2>相手に伝えたいお題を書こう</h2><p>文章は相手に見えません。AIがイラストに変えてから送ります。</p><form data-form="prompt"><label class="field"><span class="field-label">お題・伝えたいこと</span><textarea name="source" maxlength="600" placeholder="例：雨の日、窓辺で猫が外を眺めている" required>${esc(state.gameRetry?.source || '')}</textarea></label><button class="button pink full">イラストをプレビューする 🎨</button></form></div>`;
    } else if (room.phase === 'prompt') {
      content = `<div class="stage"><div class="stage-icon">🌷</div><h2>${esc(room.players.find(p => p.id === room.turnId)?.name || '相手')}さんがお題を考えています</h2><p>順番にお題を出し合います。次はあなたの番です。</p></div>`;
    } else content = `<div class="stage"><div class="stage-icon">☁️</div><h2>ゲームを始めましょう</h2><p>招待した相手が参加するとスタートします。</p>${inviteBlock()}</div>`;
    let result = '';
    if (state.lastResult) result = `<div class="panel" style="margin-top:14px"><div class="turn-badge">ROUND ${state.lastResult.round} · 結果</div><h3 style="text-align:center;margin:0 0 9px">${esc(state.lastResult.author)}さんのお題</h3>${img(state.lastResult.image, 'preview-image', '今回のイラスト')}<div class="callout"><strong>元のお題：</strong>${esc(state.lastResult.source)}<br><strong>あなたの回答：</strong>${esc(state.lastResult.answer)}</div><div style="text-align:center;margin-top:18px"><p style="margin:0 0 7px;color:#888ba1;font-size:10px">AI推定の意思疎通度</p><div class="score-number">${state.lastResult.score.percent}<small>%</small></div><div class="score-track"><span style="width:${state.lastResult.score.percent}%"></span></div><p style="color:#777b93;font-size:11px">${esc(state.lastResult.score.feedback)}</p></div><div class="score-details"><div><b>伝わった要素</b>${(state.lastResult.score.understood || []).map(item => `<p>✓ ${esc(item)}</p>`).join('') || '<p>これから見つけていこう</p>'}</div><div><b>伝わりにくかった要素</b>${(state.lastResult.score.missed || []).map(item => `<p>· ${esc(item)}</p>`).join('') || '<p>大切な意味が伝わっています</p>'}</div></div></div>`;
    return `${content}${result}${consentBlock()}`;
  }

  function chatMessages() {
    return (state.roomMessages || []).map(message => {
      const mine = message.authorId === socket.id;
      const reactions = state.reactions[message.id] || [];
      const source = state.chatSources[message.id] || state.revealed[message.id] || '';
      const body = message.type === 'image' ? `${img(message.image, '', 'AIが作成したイラスト')}${source ? `<div class="message-source">原文：${esc(source)}</div>` : ''}` : `<div class="bubble">${esc(message.text)}</div>`;
      const tools = `<div class="message-tools">${message.type === 'image' && !mine ? `<button class="tiny-action" data-action="source-request" data-id="${esc(message.id)}">原文を見せてもらう</button>` : ''}<button class="tiny-action" data-action="clarify" data-id="${esc(message.id)}">🤔 確認したい</button>${['💗','✨','😂','🤔','👏'].map(reaction => `<button class="tiny-action" data-action="reaction" data-id="${esc(message.id)}" data-reaction="${reaction}">${reaction}</button>`).join('')} ${reactions.map(item => `<span class="reaction-pill">${esc(item.reaction)}</span>`).join('')}</div>`;
      return `<div class="message ${mine ? 'mine' : 'theirs'}"><span class="message-name">${mine ? 'あなた' : esc(message.author)}</span><div class="bubble">${body}</div>${tools}</div>`;
    }).join('');
  }
  function chatStage() {
    const room = state.room;
    if (!room || room.players.length < 2) return `<div class="stage"><div class="stage-icon">🫧</div><h2>相手を待っています</h2><p>招待リンクを共有してください。参加後、役割を決めて会話を始めます。</p>${inviteBlock()}</div>`;
    const player = room.players.find(p => p.id === socket.id);
    const isImage = player?.role === 'image';
    const preview = state.chatPreview ? `<div class="preview-box"><h3>送信前プレビュー</h3><p>原文は相手に表示されません。イラストを確認してから送ってね。</p>${img(state.chatPreview.image, '', '送信前のイラスト')}<div class="callout">原文：<strong>${esc(state.chatPreview.source)}</strong></div><div class="button-row" style="justify-content:center;margin-top:11px"><button class="button soft small" data-action="chat-regenerate" ${state.chatPreview.regenerated ? 'disabled' : ''}>⟳ 再生成</button><button class="button pink small" data-action="chat-send-image">この絵を送る →</button><button class="button outline small" data-action="chat-cancel-preview">取り消す</button></div></div>` : '';
    const retry = state.chatRetry ? `<div class="callout pink" style="margin-bottom:10px">画像を作れませんでした。<button class="button soft small" data-action="chat-retry">もう一度試す</button></div>` : '';
    return `<div class="room-topline"><div><h1>ふたりの会話</h1><p>あなたは ${isImage ? '🎨 イラスト担当' : '✍️ 文章担当'} · 相手には役割に応じた形で届きます</p></div><button class="button outline small" data-action="swap-propose">役割を交換</button></div>
      <div class="chat-log" id="chat-log">${chatMessages() || `<div class="empty-state"><div class="empty-icon">💬</div><h3>会話を始めてみよう</h3><p>${isImage ? '言葉を入力するとAIがイラストを作ります。' : '相手に送りたい言葉を入力してください。'}</p></div>`}${state.chatLoading ? `<div class="stage" style="padding:14px"><div class="spinner"></div><h2>イラストを作成中…</h2></div>` : ''}</div>
      ${preview}${retry}<div class="chat-composer"><form data-form="chat"><textarea name="text" maxlength="600" placeholder="${isImage ? '絵にしたい言葉を入力…' : 'メッセージを入力…'}" ${state.chatPreview || state.chatLoading || room.phase !== 'chat' ? 'disabled' : ''} required></textarea><button class="button ${isImage ? 'pink' : 'primary'}" ${state.chatPreview || state.chatLoading || room.phase !== 'chat' ? 'disabled' : ''}>${state.chatLoading ? '作成中…' : isImage ? '絵にする ✦' : '送信 →'}</button></form><p class="chat-hint">${isImage ? '原文は相手に見えません。生成後にプレビューできます。' : '送信した文章がそのまま相手に届きます。'}</p></div>${consentBlock()}`;
  }

  function roomTemplate() {
    const game = state.room?.mode === 'game';
    const statusText = !state.room?.players?.length || state.room.players.length < 2 ? '相手を待っています' : game ? `ラウンド ${Math.max(1, (state.room.round || 1) - (state.room.phase === 'prompt' && state.lastResult ? 0 : 0))}` : '会話中';
    return `<div class="room-layout"><section class="panel room-main"><div class="room-topline"><div><h1>${game ? 'ふたりでゲーム' : 'ふたりでチャット'}</h1><p>${esc(statusText)}</p></div>${inviteBlock()}</div>${game ? gameStage() : chatStage()}</section><aside class="room-sidebar"><section class="panel"><div class="field-label">参加メンバー</div>${playerList()}</section><section class="panel"><div class="field-label">ルーム情報</div><div class="status-row"><span>モード</span><b>${game ? '交互にお題を出す' : '文章 × イラスト'}</b></div><div class="status-row" style="margin-top:7px"><span>画像生成</span><b>1日15回まで</b></div><p class="helper">画像の再生成は1ラウンドにつき1回まで。ルームが切断されると会話は終了します。</p></section><button class="button outline full" data-action="home">ルームを退出</button></aside></div>`;
  }

  function soloGameTemplate() {
    if (!state.solo) return `${titleBar('ひとりでゲーム', 'AIイラストを準備しています') }<section class="panel narrow"><div class="stage"><div class="spinner"></div><h2>お題とイラストを作成中…</h2><p>できあがるまで少し待ってね。</p></div></section>`;
    const regenerated = state.solo.regenerated;
    return `${titleBar('イラスト伝言ゲーム', `${state.solo.difficultyLabel} · お題を当てよう`)}<section class="panel narrow"><div class="stage"><div class="turn-badge">お題はまだ秘密 🤫</div><h2>絵から元の文章を想像してね</h2>${img(state.solo.image, 'guess-image', 'AIが作成したお題のイラスト')}<div class="button-row" style="justify-content:center;margin-bottom:18px"><button class="button soft small" data-action="solo-regenerate" ${regenerated ? 'disabled' : ''}>⟳ ${regenerated ? '再生成済み' : '別のイラストにする'}</button></div><form data-form="solo-guess"><label class="field"><span class="field-label">この絵が表している文章は？</span><input name="answer" maxlength="600" placeholder="思いついたことを書いてね" required></label><button class="button pink full">答え合わせをする ✨</button></form></div></section>`;
  }
  function scorePanel(score) {
    return `<p style="margin:0 0 7px;color:#888ba1;font-size:10px">AI推定の意思疎通度</p><div class="score-number">${score.percent}<small>%</small></div><div class="score-track"><span style="width:${score.percent}%"></span></div><p style="color:#777b93;font-size:11px">${esc(score.feedback)}</p><div class="score-details"><div><b>伝わった要素</b>${(score.understood || []).map(item => `<p>✓ ${esc(item)}</p>`).join('') || '<p>これから見つけていこう</p>'}</div><div><b>伝わりにくかった要素</b>${(score.missed || []).map(item => `<p>· ${esc(item)}</p>`).join('') || '<p>大切な意味が伝わっています</p>'}</div></div>`;
  }
  function soloResultTemplate() {
    const item = state.soloResult;
    if (!item) return `<section class="panel narrow"><div class="empty-state"><h3>結果がありません</h3><button class="button primary" data-action="solo-setup">もう一度遊ぶ</button></div></section>`;
    return `${titleBar('答え合わせ', 'AIのイラストと元のお題を見比べてみよう')}<section class="panel narrow">${img(item.image, 'preview-image', 'ゲームのイラスト')}<div class="callout"><strong>元のお題：</strong>${esc(item.source)}<br><strong>あなたの回答：</strong>${esc(item.answer)}</div><div style="text-align:center;margin-top:22px">${scorePanel(item.score)}</div><div class="callout" style="text-align:center">🔥 連続正解 ${state.soloStreak} 問 · 挑戦 ${state.soloAttempts} 問</div><div class="button-row" style="justify-content:center;margin-top:16px"><button class="button primary" data-action="save-solo">7日間保存する</button><button class="button soft" data-action="solo-setup">もう一度遊ぶ</button></div><p class="helper" style="text-align:center">保存はこのブラウザー内だけです。7日後に自動で削除されます。</p></section>`;
  }

  function aiSetupTemplate() {
    return `${titleBar('AIとチャット', 'あなたの言葉を、AIが違う方法で受け取ります')}<section class="panel narrow"><h2 style="margin:0 0 8px;font-size:17px">あなたの役割を選んでね</h2><p class="helper" style="margin:0 0 17px">AIはあなたと反対の役割になります。会話の文脈を保ちながら返事します。</p><div class="choice-row"><label class="choice"><input type="radio" name="ai-role" value="image" checked><span><b>🎨 イラスト担当</b><small>言葉を絵にしてAIに送る</small></span></label><label class="choice"><input type="radio" name="ai-role" value="text"><span><b>✍️ 文章担当</b><small>文章を送り、AIの絵を受け取る</small></span></label></div><div class="callout">イラスト担当を選んだ場合、AIには入力した文章ではなく、生成された画像だけが会話内容として伝わります。</div><button class="button primary full" style="margin-top:17px" data-action="ai-begin">会話を始める →</button></section>`;
  }
  function aiChatTemplate() {
    const isImage = state.aiRole === 'image';
    const log = state.aiHistory.map((item, i) => {
      const mine = item.role === 'user';
      const body = item.image ? img(item.image, '', mine && item.source ? 'あなたが送ったイラスト' : 'AIのイラスト') : `<div class="bubble">${esc(item.text)}</div>`;
      return `<div class="message ${mine ? 'mine' : 'theirs'}"><span class="message-name">${mine ? 'あなた' : 'PicTalk AI'}</span><div class="bubble">${body}${mine && item.source ? `<div class="message-source">原文：${esc(item.source)}</div>` : ''}</div></div>`;
    }).join('');
    const preview = state.aiPreview ? `<div class="preview-box"><h3>送信前プレビュー</h3><p>AIにはこの画像だけを見せます。入力文は一緒に送られません。</p>${img(state.aiPreview.image, '', 'AIへ送るイラスト')}<div class="button-row" style="justify-content:center"><button class="button soft small" data-action="ai-regenerate" ${state.aiPreview.regenerated ? 'disabled' : ''}>⟳ 再生成</button><button class="button pink small" data-action="ai-send-image">この絵をAIに送る →</button><button class="button outline small" data-action="ai-cancel-preview">取り消す</button></div></div>` : '';
    return `${titleBar('AIとチャット', `あなたは ${isImage ? '🎨 イラスト担当' : '✍️ 文章担当'} · AIは${isImage ? '文章' : 'イラスト'}で返信`)}<section class="panel narrow"><div class="chat-log" id="ai-log">${log || `<div class="empty-state"><div class="empty-icon">🤖</div><h3>何から話そう？</h3><p>${isImage ? '言葉を入力して、絵にしてAIへ送ろう。' : 'メッセージを送るとAIがイラストで返します。'}</p></div>`}${state.aiThinking ? `<div class="stage" style="padding:17px"><div class="pulse"></div>AIが返事を考えています…</div>` : ''}</div>${preview}<div class="chat-composer"><form data-form="ai-chat"><textarea name="text" maxlength="600" placeholder="${isImage ? 'イラストにしたい言葉…' : 'メッセージを入力…'}" ${state.aiPreview || state.aiThinking ? 'disabled' : ''} required>${esc(state.aiDraft)}</textarea><button class="button ${isImage ? 'pink' : 'primary'}" ${state.aiPreview || state.aiThinking ? 'disabled' : ''}>${isImage ? '絵にする ✦' : '送信 →'}</button></form><p class="chat-hint">AIチャットの履歴は保存されません。画面を閉じると消えます。</p></div><div class="button-row" style="justify-content:space-between;margin-top:17px"><button class="button outline small" data-action="ai-end">会話を終了</button><button class="button soft small" data-action="ai-switch">役割を変えて最初から</button></div></section>`;
  }

  function reportCard(report) {
    const percent = report.review?.percent;
    const left = Math.max(0, Math.ceil((report.expiresAt - Date.now()) / DAY));
    return `<article class="report-card"><h3>${esc(report.title || 'PicTalkの振り返り')}</h3><p>${new Date(report.endedAt || report.storedAt).toLocaleString('ja-JP')} · あと${left}日</p><p>${report.mode === 'solo' ? 'ひとりでゲーム' : report.mode === 'game' ? 'ふたりでゲーム' : 'ふたりでチャット'} ${percent != null ? `<span class="score-inline">· AI推定 ${esc(percent)}%</span>` : ''}</p><div class="button-row"><button class="button soft small" data-action="open-report" data-id="${esc(report.id)}">振り返る</button><button class="button outline small" data-action="delete-report" data-id="${esc(report.id)}">削除</button></div></article>`;
  }
  function reportDetailTemplate(report) {
    if (!report) return `${titleBar('振り返り', '保存済みデータが見つかりません')}<button class="button outline" data-action="reports">一覧へ</button>`;
    const review = report.review || {};
    const entries = (report.entries || []).map((entry, index) => `<div class="entry">${img(entry.image, '', `ラウンド${index + 1}のイラスト`)}<div><b>${report.mode === 'solo' ? 'あなたの回答' : `ラウンド ${entry.round || index + 1}`}</b><p><strong>元の文章：</strong>${esc(entry.source || '')}<br><strong>回答：</strong>${esc(entry.answer || '')}</p>${entry.score ? `<p><strong>伝わった割合：</strong>${entry.score.percent}%<br>${esc(entry.score.feedback || '')}</p><p><strong>伝わった要素：</strong>${esc((entry.score.understood || []).join('、') || '—')}<br><strong>伝わりにくかった要素：</strong>${esc((entry.score.missed || []).join('、') || '—')}</p>` : ''}</div></div>`).join('');
    const ratings = report.ratings ? `<div class="score-details"><div><b>参加者の自己評価（平均 / 5）</b><p>意思疎通のしやすさ：${esc(report.ratings.ease)} / 5</p><p>楽しさ：${esc(report.ratings.fun)} / 5</p><p>ストレス：${esc(report.ratings.stress)} / 5（高いほど強い）</p></div></div>` : '';
    const streak = report.streak != null ? `<div class="callout">このゲームの連続正解：${esc(report.streak)} 問</div>` : '';
    return `${titleBar(report.title || '振り返り', 'このデータはこのブラウザーに保存されています')}<section class="panel"><div class="callout">保存期限：${new Date(report.expiresAt).toLocaleDateString('ja-JP')}まで（7日後に自動削除）${report.review?.percent != null ? `<br><strong>AI推定の意思疎通度：${report.review.percent}%</strong> · ${esc(review.note || '')}` : ''}</div>${streak}${ratings}${review.points?.length || review.misses?.length ? `<div class="score-details"><div><b>伝わった要素</b>${review.points.map(p => `<p>✓ ${esc(p)}</p>`).join('')}</div><div><b>伝わりにくかった要素</b>${review.misses.map(p => `<p>· ${esc(p)}</p>`).join('')}</div></div>` : ''}<div class="report-detail">${entries || '<p>この振り返りに保存されたイラストはありません。</p>'}</div><div class="button-row"><button class="button outline" data-action="reports">振り返り一覧へ</button><button class="button soft" data-action="delete-report" data-id="${esc(report.id)}">この振り返りを削除</button></div></section>`;
  }
  function reportsTemplate() {
    return `${titleBar('振り返り', '同意したセッションを7日間保存します')}<div class="callout" style="margin-bottom:15px">保存先はこのブラウザーだけです。アカウントやサーバーには保存されません。ブラウザーデータを消去すると、ここにある振り返りも消えます。</div>${state.reports.length ? `<section class="report-grid">${state.reports.map(reportCard).join('')}</section><div class="button-row" style="justify-content:flex-end;margin-top:15px"><button class="button outline small" data-action="clear-reports">保存データをすべて削除</button></div>` : `<div class="empty-state"><div class="empty-icon">🗂️</div><h3>振り返りはまだありません</h3><p>ふたりでゲームやチャットを終えるとき、双方が同意したデータがここに表示されます。<br>ひとりゲームの結果は、結果画面から保存できます。</p></div>`}`;
  }

  function render() {
    document.title = state.screen === 'home' ? 'PicTalk — 言葉が絵になる、会話が変わる。' : 'PicTalk';
    if (state.screen === 'home') app.innerHTML = homeTemplate();
    else if (state.screen === 'solo-setup') app.innerHTML = soloSetupTemplate();
    else if (state.screen === 'create-setup') app.innerHTML = roomSetupTemplate(false);
    else if (state.screen === 'join-setup') app.innerHTML = roomSetupTemplate(true);
    else if (state.screen === 'room') app.innerHTML = roomTemplate();
    else if (state.screen === 'solo-game') app.innerHTML = soloGameTemplate();
    else if (state.screen === 'solo-result') app.innerHTML = soloResultTemplate();
    else if (state.screen === 'ai-setup') app.innerHTML = aiSetupTemplate();
    else if (state.screen === 'ai-chat') app.innerHTML = aiChatTemplate();
    else if (state.screen === 'reports') app.innerHTML = reportsTemplate();
    else if (state.screen === 'report-detail') app.innerHTML = reportDetailTemplate(state.reportDetail);
    if (state.screen === 'room' && state.room?.mode === 'chat') scrollLog('chat-log');
    if (state.screen === 'ai-chat') scrollLog('ai-log');
  }
  function scrollLog(id) { const log = document.getElementById(id); if (log) log.scrollTop = log.scrollHeight; }

  async function fetchReports() {
    try { const db = await openDb(); const all = await requestPromise(db.transaction('reports', 'readonly').objectStore('reports').getAll());
      const now = Date.now(); const tx = db.transaction('reports', 'readwrite');
      state.reports = all.filter(report => report.expiresAt > now).sort((a, b) => b.storedAt - a.storedAt);
      all.filter(report => report.expiresAt <= now).forEach(report => tx.objectStore('reports').delete(report.id));
      await transactionPromise(tx); return state.reports;
    } catch (_error) { state.reports = []; return []; }
  }
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('このブラウザーはローカル保存に対応していません。'));
      const req = indexedDB.open('pictalk-local', 1);
      req.onupgradeneeded = () => { const db = req.result; if (!db.objectStoreNames.contains('reports')) { const store = db.createObjectStore('reports', { keyPath: 'id' }); store.createIndex('expiresAt', 'expiresAt'); } };
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  function requestPromise(req) { return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); }); }
  function transactionPromise(tx) { return new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); }); }
  async function saveReport(report, announce = true) {
    const storedAt = Date.now();
    const record = { ...report, id: report.id || uid(), storedAt, expiresAt: storedAt + 7 * DAY };
    try { const db = await openDb(); const tx = db.transaction('reports', 'readwrite'); tx.objectStore('reports').put(record); await transactionPromise(tx); record._stored = true; }
    catch (_error) { record._stored = false; if (announce) showToast('この端末に振り返りを保存できませんでした。ブラウザーの保存容量をご確認ください。'); }
    return record;
  }
  async function deleteReport(id) {
    try { const db = await openDb(); const tx = db.transaction('reports', 'readwrite'); tx.objectStore('reports').delete(id); await transactionPromise(tx); } catch (_error) {}
    state.reports = state.reports.filter(report => report.id !== id); if (state.reportDetail?.id === id) state.reportDetail = null;
    if (state.screen === 'report-detail') state.screen = 'reports'; render(); showToast('振り返りを削除しました。');
  }
  async function loadReportDetail(id) {
    await fetchReports(); state.reportDetail = state.reports.find(report => report.id === id) || null; state.screen = 'report-detail'; render();
  }

  async function startSolo() {
    state.difficulty = document.querySelector('[name="difficulty"]:checked')?.value || state.difficulty;
    state.screen = 'solo-game'; state.solo = null; state.soloResult = null; render();
    const itemId = uid();
    try {
      const result = await api('/api/solo/start', { itemId, difficulty: state.difficulty });
      const labels = { easy: 'かんたん', normal: 'ふつう', hard: 'むずかしい' };
      state.solo = { ...result, difficulty: state.difficulty, difficultyLabel: labels[state.difficulty], regenerated: false };
    } catch (error) { state.screen = 'solo-setup'; render(); showToast(error.message); return; }
    render();
  }
  async function guessSolo(form) {
    const answer = new FormData(form).get('answer'); if (!String(answer || '').trim()) return;
    const button = form.querySelector('button'); button.disabled = true; button.textContent = '採点しています…';
    try {
      state.soloResult = await api('/api/solo/guess', { itemId: state.solo.itemId, answer });
      state.soloStreak = state.soloResult.score.correct ? state.soloStreak + 1 : 0; state.soloAttempts += 1;
      state.soloResult.streak = state.soloStreak; state.soloResult.title = 'ひとりのイラスト伝言ゲーム'; state.soloResult.mode = 'solo'; state.screen = 'solo-result'; render();
    }
    catch (error) { button.disabled = false; button.textContent = '答え合わせをする ✨'; showToast(error.message); }
  }
  async function regenerateSolo() {
    if (!state.solo || state.solo.regenerated) return;
    const button = document.querySelector('[data-action="solo-regenerate"]'); if (button) { button.disabled = true; button.textContent = '作成中…'; }
    try { const result = await api('/api/solo/regenerate', { itemId: state.solo.itemId }); state.solo.image = result.image; state.solo.regenerated = true; render(); }
    catch (error) { if (button) { button.disabled = false; button.textContent = '⟳ 別のイラストにする'; } showToast(error.message); }
  }
  async function saveSolo() {
    const item = state.soloResult; if (!item) return;
    const report = { id: uid(), title: 'ひとりのイラスト伝言ゲーム', mode: 'solo', streak: item.streak, endedAt: item.endedAt, players: ['あなた'], entries: [{ id: item.itemId, type: 'image', image: item.image, source: item.source, answer: item.answer, score: item.score }], review: { percent: item.score.percent, points: item.score.understood, misses: item.score.missed, note: item.score.feedback } };
    const saved = await saveReport(report, false); state.reportDetail = saved; state.screen = 'report-detail'; render(); showToast(saved._stored ? 'このブラウザーに7日間保存しました。' : '結果は表示していますが、この端末への保存に失敗しました。');
  }

  function setupCreate(form) {
    const data = new FormData(form); const mode = data.get('mode') || state.mode;
    state.mode = mode; state.screen = 'room'; state.room = null; state.roomMessages = []; state.lastResult = null; render();
    socket.emit('room:create', { mode, name: data.get('name'), preference: data.get('preference') || 'either' }, result => {
      if (result?.error) { state.screen = 'create-setup'; render(); showToast(result.error); return; }
      state.room = result.room; state.screen = 'room';
      history.replaceState({}, '', `/?room=${encodeURIComponent(result.room.code)}`); render();
    });
  }
  function setupJoin(form) {
    const data = new FormData(form); const code = String(data.get('code') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    state.screen = 'room'; render();
    socket.emit('room:join', { code, name: data.get('name'), preference: data.get('preference') || 'either' }, result => {
      if (result?.error) { state.screen = 'join-setup'; state.queryRoom = code; render(); showToast(result.error); return; }
      state.room = result.room; state.roomMessages = result.room.messages || []; state.screen = 'room';
      history.replaceState({}, '', `/?room=${encodeURIComponent(code)}`); render();
    });
  }
  async function copyInvite(url) {
    try { await navigator.clipboard.writeText(url); showToast('招待リンクをコピーしました。'); }
    catch (_error) { window.prompt('招待リンクをコピーしてください', url); }
  }
  function submitGamePrompt(form) {
    const source = new FormData(form).get('source'); if (!String(source || '').trim()) return;
    state.gameRetry = { source };
    socket.emit('game:prompt', { source, itemId: uid() });
    const button = form.querySelector('button'); button.disabled = true; button.textContent = 'イラストを作成中…';
  }
  function submitGameGuess(form) {
    const answer = new FormData(form).get('answer'); if (!String(answer || '').trim()) return;
    state.gameGuessDraft = String(answer); socket.emit('game:guess', { answer }); const button = form.querySelector('button'); button.disabled = true; button.textContent = '採点中…';
  }
  function submitChat(form) {
    const input = form.querySelector('textarea'); const text = input.value.trim(); if (!text) return;
    const player = state.room.players.find(p => p.id === socket.id);
    if (player?.role === 'image') {
      state.chatRetry = { source: text }; socket.emit('chat:generate', { text, itemId: uid() });
      const button = form.querySelector('button'); button.disabled = true; button.textContent = '作成中…';
    } else {
      socket.emit('chat:send-text', { text, itemId: uid() }); input.value = '';
    }
  }
  function submitAiChat(form) {
    const text = form.querySelector('textarea').value.trim(); if (!text || state.aiThinking) return;
    state.aiDraft = text;
    if (state.aiRole === 'image') generateAiPreview(text);
    else sendAiText(text);
  }
  async function generateAiPreview(source, regenerate = false) {
    state.aiThinking = true; render();
    const itemId = state.aiPreview?.itemId || uid();
    try {
      const image = await api('/api/image', { source, itemId, regenerate });
      state.aiPreview = { itemId, source, image: image.image, regenerated: regenerate };
      state.aiThinking = false; render();
    } catch (error) { state.aiThinking = false; render(); showToast(error.message); }
  }
  function exportAIHistory() {
    const history = state.aiHistory.slice(-10);
    let images = 0;
    return history.map(item => {
      if (!item.image) return { role: item.role, text: item.text };
      images += 1; return { role: item.role, image: images <= 3 ? item.image : undefined };
    }).filter(item => item.text || item.image);
  }
  async function sendAiText(text) {
    const prior = exportAIHistory(); state.aiThinking = true; render();
    try {
      const result = await api('/api/ai-chat', { role: 'text', text, history: prior, itemId: uid() });
      state.aiHistory.push({ role: 'user', text }, { role: 'assistant', image: result.image }); state.aiThinking = false; state.aiDraft = ''; render();
    } catch (error) { state.aiThinking = false; render(); showToast(error.message); }
  }
  async function sendAiImage() {
    if (!state.aiPreview || state.aiThinking) return;
    const preview = state.aiPreview; const prior = exportAIHistory(); state.aiThinking = true; render();
    try {
      const result = await api('/api/ai-chat', { role: 'image', image: preview.image, history: prior, itemId: preview.itemId });
      state.aiHistory.push({ role: 'user', image: preview.image, source: preview.source }, { role: 'assistant', text: result.text });
      state.aiPreview = null; state.aiThinking = false; state.aiDraft = ''; render();
    } catch (error) { state.aiThinking = false; render(); showToast(error.message); }
  }

  async function showConsentPrompt() {
    dialogRoot.innerHTML = `<div class="modal-backdrop"><section class="modal"><h2>振り返りを保存しますか？</h2><p>双方が同意した場合だけ、会話と分析をそれぞれのブラウザーに7日間保存します。下の3項目は、あなた自身の感想を記録します。</p><label class="field"><span class="field-label">意思疎通のしやすさ <b data-rating-value="ease">3 / 5</b></span><input type="range" name="rating-ease" min="1" max="5" value="3" data-rating="ease"></label><label class="field"><span class="field-label">楽しさ <b data-rating-value="fun">3 / 5</b></span><input type="range" name="rating-fun" min="1" max="5" value="3" data-rating="fun"></label><label class="field"><span class="field-label">ストレス（高いほど強い） <b data-rating-value="stress">3 / 5</b></span><input type="range" name="rating-stress" min="1" max="5" value="3" data-rating="stress"></label><div class="button-row"><button class="button primary" data-action="consent-confirm">同意して終了</button><button class="button outline" data-action="decline-confirm">保存せず終了</button></div></section></div>`;
  }
  function clearDialog() { dialogRoot.innerHTML = ''; }

  app.addEventListener('submit', event => {
    const form = event.target.closest('form[data-form]'); if (!form) return;
    event.preventDefault();
    const type = form.dataset.form;
    if (type === 'join') setupJoin(form);
    else if (type === 'create') setupCreate(form);
    else if (type === 'prompt') submitGamePrompt(form);
    else if (type === 'guess') submitGameGuess(form);
    else if (type === 'chat') submitChat(form);
    else if (type === 'solo-guess') guessSolo(form);
    else if (type === 'ai-chat') submitAiChat(form);
  });
  app.addEventListener('change', event => {
    if (event.target.name === 'difficulty') state.difficulty = event.target.value;
  });
  app.addEventListener('click', async event => {
    const target = event.target.closest('[data-action]'); if (!target) return;
    const action = target.dataset.action;
    if (action === 'home') goHome();
    else if (action === 'solo-setup') { state.screen = 'solo-setup'; state.solo = null; render(); }
    else if (action === 'solo-start') startSolo();
    else if (action === 'solo-regenerate') regenerateSolo();
    else if (action === 'save-solo') saveSolo();
    else if (action === 'create-setup') { state.mode = target.dataset.mode || 'game'; state.screen = 'create-setup'; render(); }
    else if (action === 'join-setup') { state.screen = 'join-setup'; render(); }
    else if (action === 'ai-setup') { state.screen = 'ai-setup'; render(); }
    else if (action === 'ai-begin') { state.aiRole = document.querySelector('[name="ai-role"]:checked')?.value || 'image'; state.aiHistory = []; state.aiPreview = null; state.screen = 'ai-chat'; render(); }
    else if (action === 'ai-end') { state.screen = 'home'; state.aiHistory = []; state.aiPreview = null; state.aiDraft = ''; render(); }
    else if (action === 'ai-switch') { state.aiHistory = []; state.aiDraft = ''; state.screen = 'ai-setup'; render(); }
    else if (action === 'ai-regenerate') generateAiPreview(state.aiPreview?.source, true);
    else if (action === 'ai-send-image') sendAiImage();
    else if (action === 'ai-cancel-preview') { state.aiPreview = null; render(); }
    else if (action === 'game-regenerate') socket.emit('game:regenerate');
    else if (action === 'game-cancel') { state.gamePreview = null; socket.emit('game:cancel'); }
    else if (action === 'game-send') { state.gamePreview = null; socket.emit('game:send'); }
    else if (action === 'copy-invite') copyInvite(target.dataset.url);
    else if (action === 'chat-regenerate') socket.emit('chat:regenerate', { itemId: state.chatPreview?.itemId });
    else if (action === 'chat-send-image') { socket.emit('chat:send-image', { itemId: state.chatPreview?.itemId }); state.chatPreview = null; render(); }
    else if (action === 'chat-cancel-preview') { socket.emit('chat:cancel-preview', { itemId: state.chatPreview?.itemId }); state.chatPreview = null; state.chatRetry = null; render(); }
    else if (action === 'chat-retry') { socket.emit('chat:generate', { text: state.chatRetry.source, itemId: uid() }); }
    else if (action === 'reaction') socket.emit('chat:reaction', { itemId: target.dataset.id, reaction: target.dataset.reaction });
    else if (action === 'clarify') socket.emit('chat:clarify', { itemId: target.dataset.id });
    else if (action === 'source-request') { const okay = window.confirm('送信者に原文の公開をお願いしてもいいですか？'); if (okay) socket.emit('chat:source-request', { itemId: target.dataset.id }); }
    else if (action === 'swap-propose') socket.emit('chat:role-swap', {});
    else if (action === 'consent') showConsentPrompt();
    else if (action === 'consent-confirm') {
      const ratings = { ease: Number(dialogRoot.querySelector('[name="rating-ease"]')?.value || 3), fun: Number(dialogRoot.querySelector('[name="rating-fun"]')?.value || 3), stress: Number(dialogRoot.querySelector('[name="rating-stress"]')?.value || 3) };
      clearDialog(); socket.emit('session:consent', { ratings });
    }
    else if (action === 'decline' || action === 'decline-confirm') { clearDialog(); socket.emit('session:decline'); }
    else if (action === 'reports') { state.screen = 'reports'; await fetchReports(); render(); }
    else if (action === 'open-report') loadReportDetail(target.dataset.id);
    else if (action === 'delete-report') { if (window.confirm('この振り返りを削除しますか？')) deleteReport(target.dataset.id); }
    else if (action === 'clear-reports') { if (window.confirm('保存した振り返りをすべて削除しますか？')) { for (const report of [...state.reports]) await deleteReport(report.id); state.screen = 'reports'; render(); } }
  });
  document.querySelector('.topbar').addEventListener('click', async event => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    if (target.dataset.action === 'reports') {
      if (['room', 'solo-game', 'ai-chat'].includes(state.screen)) { showToast('進行中の遊びを終えてから振り返りを開いてください。'); return; }
      state.screen = 'reports'; await fetchReports(); render();
    }
    if (target.dataset.action === 'home') { event.preventDefault(); goHome(); }
  });
  dialogRoot.addEventListener('click', event => {
    if (event.target.classList.contains('modal-backdrop')) clearDialog();
    const target = event.target.closest('[data-action]'); if (!target) return;
    if (target.dataset.action === 'consent-confirm') {
      const ratings = { ease: Number(dialogRoot.querySelector('[name="rating-ease"]')?.value || 3), fun: Number(dialogRoot.querySelector('[name="rating-fun"]')?.value || 3), stress: Number(dialogRoot.querySelector('[name="rating-stress"]')?.value || 3) };
      clearDialog(); socket.emit('session:consent', { ratings });
    } else if (target.dataset.action === 'decline-confirm') { clearDialog(); socket.emit('session:decline'); }
  });
  dialogRoot.addEventListener('input', event => {
    const slider = event.target.closest('[data-rating]'); if (!slider) return;
    const output = dialogRoot.querySelector(`[data-rating-value="${slider.dataset.rating}"]`);
    if (output) output.textContent = `${slider.value} / 5`;
  });

  socket.on('connect', () => { if (state.screen === 'room' && state.room) showToast('接続しました。'); });
  socket.on('connect_error', () => showToast('ルーム接続が不安定です。再読み込みしてみてください。'));
  socket.on('room:update', room => {
    state.room = room;
    if (state.screen === 'room') render();
  });
  socket.on('room:closed', event => { clearDialog(); if (state.screen !== 'room') return; state.room = null; state.screen = 'home'; render(); showToast(event.reason || 'ルームが終了しました。'); });
  socket.on('room:player-left', event => showToast(event.message || '相手が退出しました。'));
  socket.on('app:error', event => {
    if (state.screen === 'room' && state.room?.mode === 'game' && state.gameRetry) { state.room.phase = 'prompt'; }
    showToast(event.message || 'エラーが発生しました。'); render();
  });
  socket.on('game:preview', event => { state.gamePreview = { ...event.item, regenerated: Boolean(event.regenerated) }; state.currentGameRole = 'author'; render(); });
  socket.on('game:round', event => { state.currentGameRole = event.role; state.currentGameItem = event.item; state.gamePreview = null; state.gameRetry = null; state.lastResult = null; render(); });
  socket.on('game:result', result => { state.lastResult = result; state.currentGameItem = null; state.currentGameRole = null; state.gameGuessDraft = ''; render(); });
  socket.on('chat:progress', event => { state.chatLoading = event.active; render(); });
  socket.on('chat:preview', event => { state.chatPreview = { itemId: event.itemId, image: event.image, source: event.source, regenerated: Boolean(event.regenerated) }; state.chatRetry = null; state.chatLoading = false; render(); });
  socket.on('chat:message', message => {
    state.roomMessages.push(message);
    if (message.source) state.chatSources[message.id] = message.source;
    state.chatPreview = null; state.chatRetry = null; render();
  });
  socket.on('chat:reaction', event => { state.reactions[event.itemId] ||= []; state.reactions[event.itemId].push({ reaction: event.reaction, by: event.by }); render(); });
  socket.on('chat:clarify', event => showToast(`${event.by}さんが意味を確認したいそうです。`));
  socket.on('chat:notice', event => showToast(event.text));
  socket.on('chat:source-request', event => {
    const okay = window.confirm(`${event.requester}さんが原文の公開を希望しています。公開しますか？`);
    socket.emit('chat:source-response', { requestId: event.requestId, allow: okay });
  });
  socket.on('chat:source-revealed', event => { state.revealed[event.itemId] = event.source; render(); });
  socket.on('chat:swap-request', event => {
    const okay = window.confirm(`${event.requester}さんが役割の交換を希望しています。交換しますか？`);
    socket.emit('chat:role-swap', { accept: okay });
  });
  socket.on('session:consent-request', event => showToast(`${event.name}さんが振り返りに同意しました。あなたも同意すると保存されます。`));
  socket.on('session:recap', async event => {
    const report = await saveReport(event.recap, false);
    state.reportDetail = report; state.reports = []; state.room = null; state.screen = 'report-detail'; render();
    showToast(report._stored ? '振り返りをこのブラウザーに7日間保存しました。' : '結果を表示していますが、この端末への保存に失敗しました。ブラウザーの保存容量をご確認ください。');
  });
  socket.on('session:ended', event => { clearDialog(); state.room = null; state.screen = 'home'; render(); showToast(event.reason); });

  async function checkHealth() {
    let imageReady = false;
    try {
      const response = await fetch('/api/health');
      const health = await response.json();
      state.openAIReady = health.aiReady;
      imageReady = health.imageReady;
    } catch (_error) {}
    const apiKeysReady = state.openAIReady && imageReady;
    aiStatus.textContent = apiKeysReady ? 'APIキー設定済み' : !state.openAIReady ? 'OpenAIキー未設定' : 'Geminiキー未設定';
    document.querySelector('.online-indicator')?.classList.toggle('is-down', !apiKeysReady);
    if (state.screen === 'home') render();
  }
  if (state.queryRoom) { state.screen = 'join-setup'; state.mode = 'game'; }
  render(); checkHealth(); fetchReports();
})();
