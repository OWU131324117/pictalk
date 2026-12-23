'use strict';

require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const OpenAI = require('openai');
const { GoogleGenAI } = require('@google/genai');
const crypto = require('crypto');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 2e6 });
const PORT = Number(process.env.PORT) || 3000;
const TEXT_MODEL = process.env.OPENAI_TEXT_MODEL || 'gpt-6-luna';
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-lite-image';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const gemini = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const usage = new Map();
const soloRounds = new Map();
const DAY = 24 * 60 * 60 * 1000;
const DAILY_IMAGES = 15;
const MAX_TEXT = 600;

app.get('/api/health', (_req, res) => res.json({ ok: true, aiReady: Boolean(openai), imageReady: Boolean(GEMINI_API_KEY) }));

function requireAI(res) {
  if (openai) return true;
  res.status(503).json({ error: 'OPENAI_API_KEY が未設定です。管理者がAPIキーを設定するとAI機能を使えます。' });
  return false;
}

function logAIError(provider, stage, error, model) {
  console.error(`[${provider}:${stage}] request failed`, {
    ...(model ? { model } : {}),
    status: error?.status,
    code: error?.code,
    type: error?.type,
    requestId: error?.request_id,
    message: provider === 'gemini' && error?.type === 'gemini_api_error'
      ? geminiImageErrorMessage(error)
      : error?.message
  });
}

async function generateGeminiImage(prompt) {
  if (!gemini) {
    const error = new Error('GEMINI_API_KEY が未設定です。');
    error.status = 503;
    error.code = 'GEMINI_API_KEY_MISSING';
    throw error;
  }

  let response;
  try {
    response = await gemini.interactions.create({
      model: IMAGE_MODEL,
      store: false,
      input: prompt,
      response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: '1:1', image_size: '1K' }
    });
  } catch (cause) {
    const error = new Error(cause?.message || 'Gemini API request failed');
    error.status = cause?.status;
    error.code = cause?.code;
    error.type = 'gemini_api_error';
    error.request_id = cause?.requestId || cause?.request_id;
    throw error;
  }

  const imagePart = response?.output_image || response?.outputImage || response?.steps
    ?.filter(step => step.type === 'model_output')
    .flatMap(step => step.content || [])
    .find(part => part.type === 'image' && part.data);
  const imageData = imagePart?.data;
  if (!imageData) {
    const error = new Error('Gemini APIから画像が返りませんでした。');
    error.status = 502;
    error.code = 'IMAGE_OUTPUT_MISSING';
    throw error;
  }
  return `data:${imagePart.mime_type || imagePart.mimeType || 'image/png'};base64,${imageData}`;
}

function geminiImageErrorMessage(error) {
  if (error?.code === 'GEMINI_API_KEY_MISSING') return 'GEMINI_API_KEY が未設定です。';
  if (error?.code === 'IMAGE_OUTPUT_MISSING') return 'Gemini APIから画像が返りませんでした。少し待ってから再試行してください。';
  if (error?.status === 401 || error?.status === 403) return 'Gemini APIキーまたは利用権限を確認してください。';
  if (error?.status === 402) return 'Gemini APIの前払いクレジットが不足しています。Google AI StudioのBillingで残高を確認し、必要に応じてクレジットを追加してください。';
  if (error?.status === 404) return '指定したGemini画像生成モデルを利用できません。管理者に設定を確認してもらってください。';
  if (error?.status === 429) return '画像生成の利用上限に達しました。少し時間をおいて再試行してください。';
  if (Number(error?.status) >= 500) return 'Gemini画像生成サービスで一時的なエラーが発生しました。少し待ってから再試行してください。';
  return '画像を作れませんでした。少し待ってから再試行してください。';
}

function clientKey(req) {
  const id = String(req.get('x-client-id') || '').slice(0, 100);
  return id || `ip:${req.ip}`;
}

function usageFor(key) {
  const today = new Date().toISOString().slice(0, 10);
  let value = usage.get(key);
  if (!value || value.date !== today) {
    value = { date: today, count: 0, items: new Map() };
    usage.set(key, value);
  }
  return value;
}

function reserveImage(key, itemId, regenerate) {
  const ledger = usageFor(key);
  const id = String(itemId || '').slice(0, 100);
  if (!id) return { error: '画像生成IDがありません。' };
  if (ledger.count >= DAILY_IMAGES) return { error: `1日の画像生成上限（${DAILY_IMAGES}回）に達しました。` };
  const item = ledger.items.get(id);
  if (regenerate) {
    if (!item) return { error: '先に画像を生成してください。' };
    if (item.regenerated) return { error: 'この画像の再生成は1回までです。' };
    item.regenerated = true;
  } else {
    if (item) return { error: 'この内容はすでに生成されています。' };
    ledger.items.set(id, { regenerated: false });
  }
  ledger.count += 1;
  return { remaining: DAILY_IMAGES - ledger.count };
}

async function makeImage(source, key, itemId, regenerate = false) {
  if (!GEMINI_API_KEY) {
    const error = new Error('GEMINI_API_KEY が未設定です。');
    error.status = 503;
    error.code = 'GEMINI_API_KEY_MISSING';
    throw error;
  }
  const reserved = reserveImage(key, itemId, regenerate);
  if (reserved.error) {
    const error = new Error(reserved.error);
    error.status = 429;
    throw error;
  }
  const prompt = [
    'Create one clear, charming illustration that communicates the meaning and emotion of the following Japanese idea.',
    'Use a polished, friendly editorial picture-book style with soft pastel blue and pink accents, expressive characters, a simple readable composition, and no written words, letters, captions, logos, or speech bubbles.',
    'Do not add unrelated objects. Keep the central meaning recognizable. This is an illustration for a communication game.',
    `Idea: ${String(source).slice(0, MAX_TEXT)}`
  ].join('\n');
  try {
    const image = await generateGeminiImage(prompt);
    return { image, remaining: reserved.remaining };
  } catch (error) {
    logAIError('gemini', 'image generation', error, IMAGE_MODEL);
    if (error.type !== 'gemini_api_error') throw error;
    const wrapped = new Error(geminiImageErrorMessage(error));
    wrapped.status = [402, 429].includes(Number(error.status)) ? Number(error.status) : 502;
    wrapped.code = 'GEMINI_IMAGE_ERROR';
    throw wrapped;
  }
}

async function jsonCompletion(messages, model = TEXT_MODEL) {
  if (!openai) throw Object.assign(new Error('OPENAI_API_KEY が未設定です。'), { status: 503 });
  const result = await openai.chat.completions.create({
    model,
    messages,
    response_format: { type: 'json_object' },
    reasoning_effort: 'none',
    max_completion_tokens: 700
  });
  return JSON.parse(result.choices?.[0]?.message?.content || '{}');
}

async function scoreMeaning(answer, source, image, difficulty = 'normal') {
  const level = { easy: 'やさしめ。言い換えや感情の理解も広く正解として認める', normal: '標準。中心となる出来事と気持ちを見る', hard: 'むずかしめ。具体的な状況や細部まで一致するかを見る' }[difficulty] || '標準。中心となる出来事と気持ちを見る';
  const content = [
    { type: 'text', text: `あなたは日本語のイラスト伝言ゲームのやさしく公平な審判です。画像、元の文章、回答を比較してください。難易度: ${level}\n元の文章: ${source}\n回答: ${answer}\n意味が部分的に合っていれば評価し、表現の違いだけで減点しないでください。次のJSONのみ返してください: {"percent":0から100,"understood":[短い要素],"missed":[短い要素],"feedback":"一文の感想","correct":trueまたはfalse}` },
    { type: 'image_url', image_url: { url: image, detail: 'low' } }
  ];
  const parsed = await jsonCompletion([{ role: 'user', content }]);
  return {
    percent: Math.max(0, Math.min(100, Math.round(Number(parsed.percent) || 0))),
    understood: Array.isArray(parsed.understood) ? parsed.understood.slice(0, 5).map(String) : [],
    missed: Array.isArray(parsed.missed) ? parsed.missed.slice(0, 5).map(String) : [],
    feedback: String(parsed.feedback || 'イラストから伝わったものを見てみましょう。').slice(0, 240),
    correct: Boolean(parsed.correct)
  };
}

function makeId() { return crypto.randomBytes(16).toString('hex'); }
function makeCode() { return crypto.randomBytes(3).toString('hex').toUpperCase(); }
function cleanName(name) { return String(name || 'ゲスト').trim().slice(0, 20) || 'ゲスト'; }

function publicRoom(room) {
  return {
    code: room.code,
    mode: room.mode,
    phase: room.phase,
    players: [...room.players.values()].map(player => ({ id: player.id, name: player.name, role: player.role, preference: player.preference, points: player.points, streak: player.streak })),
    hostId: room.hostId,
    round: room.round,
    turnId: room.turnId,
    messages: room.mode === 'chat' ? room.publicMessages : [],
    recapConsents: [...room.recapConsents]
  };
}

function sendRoom(room) { io.to(room.code).emit('room:update', publicRoom(room)); }

function assignRoles(players) {
  const list = [...players.values()];
  if (list.length < 2) return;
  const [a, b] = list;
  const pa = a.preference;
  const pb = b.preference;
  let aRole;
  if (pa !== 'either' && pb === 'either') aRole = pa;
  else if (pb !== 'either' && pa === 'either') aRole = pb === 'image' ? 'text' : 'image';
  else if (pa !== 'either' && pb !== 'either' && pa !== pb) aRole = pa;
  else aRole = Math.random() < 0.5 ? 'image' : 'text';
  a.role = aRole;
  b.role = aRole === 'image' ? 'text' : 'image';
}

function roomFor(socket) {
  const code = socket.data.roomCode;
  const room = code && rooms.get(code);
  return room;
}

function dropRoom(room) {
  if (!room) return;
  rooms.delete(room.code);
  io.to(room.code).emit('room:closed', { reason: 'ルームが終了しました。' });
}

function recapFor(room) {
  return {
    id: makeId(),
    mode: room.mode,
    title: room.mode === 'game' ? 'ふたりのイラスト伝言ゲーム' : 'PicTalkチャット',
    endedAt: new Date().toISOString(),
    players: [...room.players.values()].map(p => p.name),
    ratings: averageRatings(room),
    entries: room.history,
    scores: room.scores
  };
}

function averageRatings(room) {
  const ratings = [...room.ratings.values()];
  if (!ratings.length) return null;
  const result = {};
  for (const key of ['ease', 'fun', 'stress']) {
    result[key] = Math.round(ratings.reduce((sum, item) => sum + item[key], 0) / ratings.length * 10) / 10;
  }
  return result;
}

async function finishWithConsent(room) {
  room.phase = 'ended';
  const recap = recapFor(room);
  let review = null;
  if (room.mode === 'chat' && room.history.some(item => item.type === 'image')) {
    try {
      review = await createReview(room.history);
    } catch (_error) {
      review = { percent: null, note: '振り返りの分析に失敗しました。会話内容はこのルーム終了後に破棄されます。', points: [], misses: [] };
    }
  } else if (room.scores.length) {
    const average = Math.round(room.scores.reduce((sum, score) => sum + score.percent, 0) / room.scores.length);
    review = { percent: average, note: '各ラウンドのAI採点の平均です。', points: [], misses: [] };
  }
  io.to(room.code).emit('session:recap', { recap: { ...recap, review } });
  room.phase = 'ended';
  setTimeout(() => dropRoom(room), 2000);
}

async function createReview(entries) {
  const pairs = entries.filter(entry => entry.type === 'image').slice(-8);
  if (!pairs.length) return { percent: null, note: '画像を使ったやりとりがないため、割合は算出しません。', points: [], misses: [] };
  const content = [{ type: 'text', text: `以下の各画像と送信者の原文から、相手に伝わった意味を総合評価してください。元の文章と画像の一致、さらに実際の会話に表れた理解を考慮します。日本語で次のJSONのみ返してください: {"percent":0から100,"points":[伝わった要素を最大4つ],"misses":[伝わりにくかった要素を最大4つ],"note":"短いまとめ"}` }];
  for (const pair of pairs) {
    content.push({ type: 'text', text: `送信者: ${pair.author || '参加者'}\n元の文章: ${pair.source || ''}` });
    content.push({ type: 'image_url', image_url: { url: pair.image, detail: 'low' } });
  }
  const visibleTexts = entries.filter(item => item.type === 'text').slice(-24).map(item => `${item.author || '参加者'}: ${String(item.text || '').slice(0, 300)}`);
  if (visibleTexts.length) content.push({ type: 'text', text: `会話で相手に見えていた文章の一部:\n${visibleTexts.join('\n')}` });
  const parsed = await jsonCompletion([{ role: 'user', content }]);
  return {
    percent: Math.max(0, Math.min(100, Math.round(Number(parsed.percent) || 0))),
    points: Array.isArray(parsed.points) ? parsed.points.slice(0, 4).map(String) : [],
    misses: Array.isArray(parsed.misses) ? parsed.misses.slice(0, 4).map(String) : [],
    note: String(parsed.note || '会話を振り返りました。').slice(0, 240)
  };
}

app.post('/api/solo/start', async (req, res) => {
  if (!requireAI(res)) return;
  const difficulty = ['easy', 'normal', 'hard'].includes(req.body?.difficulty) ? req.body.difficulty : 'normal';
  const itemId = String(req.body?.itemId || '').slice(0, 100);
  if (!itemId) return res.status(400).json({ error: 'ラウンドIDがありません。' });
  const key = clientKey(req);
  const reserved = reserveImage(key, itemId, false);
  if (reserved.error) return res.status(429).json({ error: reserved.error });
  let phase = 'topic generation';
  try {
    const answer = await jsonCompletion([{ role: 'user', content: `イラスト伝言ゲーム用のお題を1つ日本語で作成してください。${{ easy: '日常的で単純な出来事。', normal: '情景や気持ちを含む想像しやすい出来事。', hard: '意外性があり複数の要素を含む出来事。' }[difficulty]} 12〜35文字の自然な一文にし、画像にしやすく、知識や固有名詞を必要としないもの。JSON: {"source":"お題の一文"}` }]);
    const source = String(answer.source || '雨の日に猫が窓の外を眺めている').slice(0, MAX_TEXT);
    const prompt = `Create one clear, charming illustration for a Japanese communication guessing game. Show only the following idea through imagery; do not reveal it in written words. Use a polished editorial picture-book style, soft pastel blue and pink accents, one readable composition, no text or logos. Idea: ${source}`;
    phase = 'image generation';
    const image = await generateGeminiImage(prompt);
    soloRounds.set(itemId, { owner: key, source, image, difficulty, createdAt: Date.now() });
    res.json({ itemId, image, remaining: reserved.remaining });
  } catch (error) {
    const provider = phase === 'image generation' ? 'gemini' : 'openai';
    logAIError(provider, `solo ${phase}`, error, phase === 'image generation' ? IMAGE_MODEL : TEXT_MODEL);
    const message = error.code === 'GEMINI_API_KEY_MISSING'
      ? error.message
      : phase === 'image generation'
        ? geminiImageErrorMessage(error)
        : 'お題を作れませんでした。少し待ってから新しいラウンドでお試しください。';
    res.status(error.status || 502).json({ error: message });
  }
});

app.post('/api/solo/guess', async (req, res) => {
  if (!requireAI(res)) return;
  const itemId = String(req.body?.itemId || '');
  const round = soloRounds.get(itemId);
  if (!round || round.owner !== clientKey(req)) return res.status(404).json({ error: 'ラウンドが見つかりません。新しいゲームを始めてください。' });
  if (round.scoring) return res.status(409).json({ error: '回答を採点中です。少し待ってください。' });
  const answer = String(req.body?.answer || '').trim().slice(0, MAX_TEXT);
  if (!answer) return res.status(400).json({ error: '答えを入力してください。' });
  round.scoring = true;
  try {
    const score = await scoreMeaning(answer, round.source, round.image, round.difficulty);
    soloRounds.delete(itemId);
    res.json({ itemId, source: round.source, image: round.image, answer, score, difficulty: round.difficulty, endedAt: new Date().toISOString() });
  } catch (_error) { round.scoring = false; res.status(502).json({ error: '回答を採点できませんでした。もう一度お試しください。' }); }
});

app.post('/api/solo/regenerate', async (req, res) => {
  const itemId = String(req.body?.itemId || '');
  const round = soloRounds.get(itemId);
  if (!round || round.owner !== clientKey(req)) return res.status(404).json({ error: 'ラウンドが見つかりません。' });
  try {
    const image = await makeImage(round.source, round.owner, itemId, true);
    round.image = image.image;
    res.json({ image: round.image, remaining: image.remaining });
  } catch (error) { res.status(error.status || 502).json({ error: error.message }); }
});

app.post('/api/image', async (req, res) => {
  const source = String(req.body?.source || '').trim();
  if (!source || source.length > MAX_TEXT) return res.status(400).json({ error: `文章は1〜${MAX_TEXT}文字で入力してください。` });
  try {
    const result = await makeImage(source, clientKey(req), req.body?.itemId, Boolean(req.body?.regenerate));
    res.json(result);
  } catch (error) { res.status(error.status || 502).json({ error: error.message }); }
});

app.post('/api/ai-chat', async (req, res) => {
  if (!requireAI(res)) return;
  const role = req.body?.role === 'image' ? 'image' : 'text';
  const text = String(req.body?.text || '').trim().slice(0, MAX_TEXT);
  const image = String(req.body?.image || '');
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-12) : [];
  try {
    if (role === 'image') {
      if (!image.startsWith('data:image/')) return res.status(400).json({ error: 'イラストが見つかりません。' });
      const messages = [{ role: 'system', content: 'あなたはPicTalkの会話相手です。相手の文章ではなく、受け取ったイラストを見て日本語で返事します。画像から読み取れることを尊重し、断定しすぎず、親しみやすく自然に短く返してください。前の会話の流れも保ちます。' }];
    for (const item of history) {
      if (item.role === 'assistant' && item.text) messages.push({ role: 'assistant', content: String(item.text).slice(0, 500) });
      if (item.role === 'user' && item.text) messages.push({ role: 'user', content: String(item.text).slice(0, 500) });
      if ((item.role === 'user' || item.role === 'assistant') && item.image?.startsWith('data:image/')) messages.push({ role: 'user', content: [{ type: 'text', text: item.role === 'assistant' ? '先ほどあなたが返したイラストです。会話の流れを保ってください。' : '相手が送ったイラストです。画像から会話を続けてください。' }, { type: 'image_url', image_url: { url: item.image, detail: 'low' } }] });
      }
      messages.push({ role: 'user', content: [{ type: 'text', text: '新しく届いたイラストです。元の文章は受け取っていません。この画像を見て自然に返事してください。' }, { type: 'image_url', image_url: { url: image, detail: 'low' } }] });
      const completion = await openai.chat.completions.create({ model: TEXT_MODEL, messages, reasoning_effort: 'none', max_completion_tokens: 240 });
      return res.json({ type: 'text', text: completion.choices?.[0]?.message?.content?.slice(0, 600) || '素敵なイラストですね。どんな気持ちで描いたのか気になります。' });
    }
    if (!text) return res.status(400).json({ error: '文章を入力してください。' });
    const messages = [{ role: 'system', content: 'あなたはPicTalkの会話相手です。自然で親しみやすい日本語で、相手の話を受け止め、文脈に合った短い返事または場面描写をします。今回あなたはイラスト担当なので、返答の意味が絵にしやすいようにします。' }];
    for (const item of history) {
      if (item.role === 'assistant' && item.text) messages.push({ role: 'assistant', content: String(item.text).slice(0, 500) });
      if (item.role === 'user' && item.text) messages.push({ role: 'user', content: String(item.text).slice(0, 500) });
      if ((item.role === 'user' || item.role === 'assistant') && item.image?.startsWith('data:image/')) messages.push({ role: 'user', content: [{ type: 'text', text: item.role === 'assistant' ? 'Earlier you replied with this illustration. Keep the conversation context.' : 'An illustration the user sent earlier. Use it as conversation context.' }, { type: 'image_url', image_url: { url: item.image, detail: 'low' } }] });
    }
    messages.push({ role: 'user', content: text });
    const completion = await openai.chat.completions.create({ model: TEXT_MODEL, messages, reasoning_effort: 'none', max_completion_tokens: 220 });
    const imagePrompt = completion.choices?.[0]?.message?.content?.slice(0, 600) || 'A warm, friendly illustration responding to the conversation';
    const itemId = String(req.body?.itemId || makeId());
    const generated = await makeImage(imagePrompt, clientKey(req), itemId, false);
    res.json({ type: 'image', image: generated.image, remaining: generated.remaining });
  } catch (error) {
    const imageError = error.code === 'GEMINI_API_KEY_MISSING' || error.code === 'GEMINI_IMAGE_ERROR' || error.code === 'IMAGE_OUTPUT_MISSING';
    res.status(error.status || 502).json({ error: imageError ? error.message : 'AIの返信を作れませんでした。少し待ってから再試行してください。' });
  }
});

io.on('connection', socket => {
  socket.on('room:create', ({ mode, name, preference } = {}, ack = () => {}) => {
    if (socket.data.roomCode) return ack({ error: 'すでにルームに参加しています。' });
    const code = makeCode();
    const room = {
      code, mode: mode === 'chat' ? 'chat' : 'game', hostId: socket.id,
      players: new Map(), phase: 'waiting', round: 1, turnId: socket.id,
      publicMessages: [], history: [], scores: [], recapConsents: new Set(),
      chatRequests: new Map(), imagePreviews: new Map(), generatingImages: new Set(), ratings: new Map(), createdAt: Date.now()
    };
    room.players.set(socket.id, { id: socket.id, name: cleanName(name), preference: ['image', 'text'].includes(preference) ? preference : 'either', role: null, points: 0, streak: 0 });
    rooms.set(code, room);
    socket.join(code); socket.data.roomCode = code;
    ack({ room: publicRoom(room) });
  });

  socket.on('room:join', ({ code, name, preference } = {}, ack = () => {}) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return ack({ error: 'ルームが見つかりません。招待コードを確認してください。' });
    if (room.players.size >= 2) return ack({ error: 'このルームは満員です。' });
    if (socket.data.roomCode) return ack({ error: 'すでに別のルームに参加しています。' });
    room.players.set(socket.id, { id: socket.id, name: cleanName(name), preference: ['image', 'text'].includes(preference) ? preference : 'either', role: null, points: 0, streak: 0 });
    if (!room.players.has(room.hostId)) room.hostId = [...room.players.keys()][0];
    socket.join(room.code); socket.data.roomCode = room.code;
    assignRoles(room.players);
    room.phase = room.mode === 'game' ? 'prompt' : 'chat';
    room.turnId = room.players.has(room.hostId) ? room.hostId : [...room.players.keys()][0];
    sendRoom(room);
    ack({ room: publicRoom(room) });
  });

  socket.on('game:prompt', async ({ source, itemId } = {}) => {
    const room = roomFor(socket);
    if (!room || room.mode !== 'game' || room.players.size < 2 || room.phase !== 'prompt' || socket.id !== room.turnId) return;
    const phrase = String(source || '').trim().slice(0, MAX_TEXT);
    if (!phrase) return socket.emit('app:error', { message: 'お題を入力してください。' });
    room.phase = 'generating'; sendRoom(room);
    try {
      const result = await makeImage(phrase, socket.handshake.auth?.clientId || `ip:${socket.handshake.address}`, itemId, false);
      const entry = { id: String(itemId || makeId()), type: 'image', source: phrase, image: result.image, author: room.players.get(socket.id)?.name, authorId: socket.id, round: room.round, createdAt: new Date().toISOString() };
      room.current = entry; room.phase = 'preview';
      io.to(socket.id).emit('game:preview', { item: entry, remaining: result.remaining });
      sendRoom(room);
    } catch (error) { room.phase = 'prompt'; socket.emit('app:error', { message: error.message }); sendRoom(room); }
  });

  socket.on('game:regenerate', async () => {
    const room = roomFor(socket); const current = room?.current;
    if (!room || room.phase !== 'preview' || !current || current.authorId !== socket.id) return;
    room.phase = 'generating'; sendRoom(room);
    try {
      const result = await makeImage(current.source, socket.handshake.auth?.clientId || `ip:${socket.handshake.address}`, current.id, true);
      current.image = result.image; room.phase = 'preview';
      socket.emit('game:preview', { item: current, remaining: result.remaining, regenerated: true }); sendRoom(room);
    } catch (error) { room.phase = 'preview'; socket.emit('app:error', { message: error.message }); sendRoom(room); }
  });

  socket.on('game:send', () => {
    const room = roomFor(socket); const current = room?.current;
    if (!room || room.phase !== 'preview' || !current || current.authorId !== socket.id) return;
    const guesser = [...room.players.keys()].find(id => id !== socket.id);
    room.phase = 'guess';
    socket.emit('game:round', { role: 'author', item: { ...current } });
    io.to(guesser).emit('game:round', { role: 'guesser', item: { id: current.id, image: current.image, author: current.author, round: current.round } });
    sendRoom(room);
  });

  socket.on('game:cancel', () => {
    const room = roomFor(socket); const current = room?.current;
    if (!room || room.phase !== 'preview' || !current || current.authorId !== socket.id) return;
    room.current = null; room.phase = 'prompt';
    sendRoom(room);
  });

  socket.on('game:guess', async ({ answer } = {}) => {
    const room = roomFor(socket);
    if (!room || room.mode !== 'game' || room.phase !== 'guess' || !room.current) return;
    const expectedGuesser = [...room.players.keys()].find(id => id !== room.turnId);
    if (socket.id !== expectedGuesser) return;
    const guess = String(answer || '').trim().slice(0, MAX_TEXT);
    if (!guess) return socket.emit('app:error', { message: '回答を入力してください。' });
    room.phase = 'scoring'; sendRoom(room);
    try {
      const score = await scoreMeaning(guess, room.current.source, room.current.image);
      const result = { ...room.current, answer: guess, score, endedAt: new Date().toISOString() };
      const player = room.players.get(socket.id);
      player.points += score.percent;
      player.streak = score.correct ? player.streak + 1 : 0;
      room.history.push(result); room.scores.push(score); room.current = null;
      io.to(room.code).emit('game:result', result);
      room.round += 1;
      room.turnId = expectedGuesser;
      room.phase = 'prompt'; sendRoom(room);
    } catch (_error) { room.phase = 'guess'; socket.emit('app:error', { message: '採点に失敗しました。回答を送信し直してください。' }); sendRoom(room); }
  });

  socket.on('chat:generate', async ({ text, itemId } = {}) => {
    const room = roomFor(socket); const player = room?.players.get(socket.id);
    if (!room || room.mode !== 'chat' || room.players.size !== 2 || !player || room.phase !== 'chat') return;
    const source = String(text || '').trim().slice(0, MAX_TEXT);
    if (!source) return;
    const id = String(itemId || makeId());
    if (player.role === 'image') {
      if (room.generatingImages.has(socket.id)) return;
      if ([...room.imagePreviews.values()].some(preview => preview.ownerId === socket.id)) return;
      room.generatingImages.add(socket.id);
      socket.emit('chat:progress', { itemId: id, active: true });
      try {
        const generated = await makeImage(source, socket.handshake.auth?.clientId || `ip:${socket.handshake.address}`, id, false);
        room.imagePreviews.set(id, { ownerId: socket.id, source, image: generated.image, author: player.name });
        socket.emit('chat:preview', { itemId: id, image: generated.image, source, remaining: generated.remaining });
      } catch (error) { socket.emit('app:error', { message: error.message }); }
      room.generatingImages.delete(socket.id);
      socket.emit('chat:progress', { itemId: id, active: false });
    } else socket.emit('app:error', { message: '文章担当はテキスト送信を使ってください。' });
  });

  socket.on('chat:regenerate', async ({ itemId } = {}) => {
    const room = roomFor(socket); const preview = room?.imagePreviews.get(itemId);
    if (!room || room.phase !== 'chat' || !preview || preview.ownerId !== socket.id) return;
    socket.emit('chat:progress', { itemId, active: true });
    try {
      const generated = await makeImage(preview.source, socket.handshake.auth?.clientId || `ip:${socket.handshake.address}`, itemId, true);
      preview.image = generated.image;
      socket.emit('chat:preview', { itemId, image: preview.image, source: preview.source, regenerated: true, remaining: generated.remaining });
    } catch (error) { socket.emit('app:error', { message: error.message }); }
    socket.emit('chat:progress', { itemId, active: false });
  });

  socket.on('chat:send-image', ({ itemId } = {}) => {
    const room = roomFor(socket); const preview = room?.imagePreviews.get(itemId); const player = room?.players.get(socket.id);
    if (!room || room.mode !== 'chat' || room.phase !== 'chat' || player?.role !== 'image' || !preview || preview.ownerId !== socket.id) return;
    room.imagePreviews.delete(itemId);
    const entry = { id: itemId, type: 'image', image: preview.image, source: preview.source, author: preview.author, authorId: socket.id, createdAt: new Date().toISOString() };
    room.history.push(entry);
    const message = { id: itemId, type: 'image', image: preview.image, author: preview.author, authorId: socket.id, createdAt: entry.createdAt };
    room.publicMessages.push(message);
    socket.emit('chat:message', { ...message, source: preview.source });
    socket.to(room.code).emit('chat:message', message);
  });

  socket.on('chat:cancel-preview', ({ itemId } = {}) => {
    const room = roomFor(socket); const preview = room?.imagePreviews.get(itemId);
    if (!preview || preview.ownerId !== socket.id) return;
    room.imagePreviews.delete(itemId);
  });

  socket.on('chat:send-text', ({ text, itemId } = {}) => {
    const room = roomFor(socket); const player = room?.players.get(socket.id);
    if (!room || room.mode !== 'chat' || room.players.size !== 2 || !player || room.phase !== 'chat' || player.role !== 'text') return;
    const source = String(text || '').trim().slice(0, MAX_TEXT);
    if (!source) return;
    const id = String(itemId || makeId());
    const entry = { id, type: 'text', text: source, source, author: player.name, authorId: socket.id, createdAt: new Date().toISOString() };
    room.history.push(entry);
    const message = { id, type: 'text', text: source, author: player.name, authorId: socket.id, createdAt: entry.createdAt };
    room.publicMessages.push(message); io.to(room.code).emit('chat:message', message);
  });

  socket.on('chat:reaction', ({ itemId, reaction } = {}) => {
    const room = roomFor(socket);
    if (!room || !['💗', '✨', '😂', '🤔', '👏'].includes(reaction)) return;
    io.to(room.code).emit('chat:reaction', { itemId, reaction, by: room.players.get(socket.id)?.name });
  });

  socket.on('chat:clarify', ({ itemId } = {}) => {
    const room = roomFor(socket); if (!room) return;
    io.to(room.code).emit('chat:clarify', { itemId, by: room.players.get(socket.id)?.name });
  });

  socket.on('chat:source-request', ({ itemId } = {}) => {
    const room = roomFor(socket); const entry = room?.history.find(item => item.id === itemId && item.type === 'image');
    if (!room || !entry || entry.author === room.players.get(socket.id)?.name) return;
    const ownerId = entry.authorId;
    const requestId = makeId();
    room.chatRequests.set(requestId, { itemId, requester: socket.id, ownerId });
    io.to(ownerId).emit('chat:source-request', { requestId, itemId, requester: room.players.get(socket.id)?.name });
  });

  socket.on('chat:source-response', ({ requestId, allow } = {}) => {
    const room = roomFor(socket); const request = room?.chatRequests.get(requestId);
    if (!room || !request || request.ownerId !== socket.id) return;
    room.chatRequests.delete(requestId);
    if (allow) {
      const entry = room.history.find(item => item.id === request.itemId);
      io.to(request.requester).emit('chat:source-revealed', { itemId: request.itemId, source: entry?.source || '' });
    }
  });

  socket.on('chat:role-swap', ({ accept } = {}) => {
    const room = roomFor(socket); if (!room || room.mode !== 'chat') return;
    if (room.phase !== 'chat' || room.generatingImages.size || room.imagePreviews.size) {
      socket.emit('app:error', { message: '画像のプレビューが終わってから役割を交換してください。' });
      return;
    }
    if (accept === true && room.swapRequest && room.swapRequest !== socket.id) {
      for (const player of room.players.values()) player.role = player.role === 'image' ? 'text' : 'image';
      room.swapRequest = null; sendRoom(room); io.to(room.code).emit('chat:notice', { text: 'お互いの役割を交換しました。' });
    } else if (accept !== false) {
      room.swapRequest = socket.id;
      socket.to(room.code).emit('chat:swap-request', { requester: room.players.get(socket.id)?.name });
    } else room.swapRequest = null;
  });

  socket.on('session:consent', ({ ratings } = {}) => {
    const room = roomFor(socket); if (!room || room.players.size < 2 || room.phase === 'ended') return;
    if (room.phase === 'generating' || room.phase === 'scoring' || room.generatingImages.size) {
      socket.emit('app:error', { message: '画像の作成・採点が終わってから振り返りを選んでください。' });
      return;
    }
    room.recapConsents.add(socket.id);
    const values = {};
    for (const key of ['ease', 'fun', 'stress']) values[key] = Math.max(1, Math.min(5, Math.round(Number(ratings?.[key]) || 3)));
    room.ratings.set(socket.id, values);
    room.phase = 'ending';
    sendRoom(room);
    if (room.recapConsents.size === room.players.size) finishWithConsent(room);
    else socket.to(room.code).emit('session:consent-request', { name: room.players.get(socket.id)?.name });
  });

  socket.on('session:decline', () => {
    const room = roomFor(socket); if (!room) return;
    room.phase = 'ended';
    io.to(room.code).emit('session:ended', { reason: '振り返りを保存せずに終了しました。' });
    setTimeout(() => dropRoom(room), 1000);
  });

  socket.on('disconnect', () => {
    const room = roomFor(socket); if (!room) return;
    dropRoom(room);
  });
});

// Remove abandoned in-memory state. None of this data is written to disk.
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, round] of soloRounds) if (round.createdAt < cutoff) soloRounds.delete(id);
  for (const [key, ledger] of usage) if (ledger.date !== new Date().toISOString().slice(0, 10)) usage.delete(key);
}, 10 * 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => console.log(`PicTalk listening on ${PORT}`));
