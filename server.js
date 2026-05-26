const express = require('express');
const session = require('express-session');
const Anthropic = require('@anthropic-ai/sdk');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// Cache extracted playbook text for use as AI context
let playbookText = null;

function getPlaybookText() {
  if (playbookText) return playbookText;
  const html = fs.readFileSync(path.join(__dirname, 'public', 'playbook.html'), 'utf8');
  const $ = cheerio.load(html);
  $('script, style, img').remove();
  // Extract each section with its heading for better context
  const sections = [];
  $('main section').each((_, el) => {
    const title = $(el).find('h2').first().text().trim();
    const body = $(el).text().replace(/\s+/g, ' ').trim();
    if (body) sections.push(title ? `## ${title}\n${body}` : body);
  });
  playbookText = sections.join('\n\n');
  return playbookText;
}

// Users stored as JSON in env var: [{"username":"alice","password":"secret"}]
function findUser(username, password) {
  try {
    const users = JSON.parse(process.env.USERS || '[]');
    return users.find(u => u.username === username && u.password === password) || null;
  } catch {
    return null;
  }
}

function requireAuth(req, res, next) {
  if (req.session?.authenticated) return next();
  res.redirect('/login');
}

app.set('trust proxy', 1);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 8 * 60 * 60 * 1000, // 8 hours
  },
}));

app.get('/login', (req, res) => {
  if (req.session?.authenticated) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', (req, res) => {
  const { username, password } = req.body;
  const user = findUser(username?.trim(), password);
  if (user) {
    req.session.authenticated = true;
    req.session.username = username.trim();
    res.redirect('/');
  } else {
    res.redirect('/login?error=1');
  }
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

app.get('/', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'playbook.html'));
});

app.post('/api/chat', requireAuth, async (req, res) => {
  const { messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array required' });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
  }

  const client = new Anthropic({ apiKey });
  const content = getPlaybookText();

  const systemPrompt = `You are a concise, knowledgeable assistant for the Lemon & Kasteel Operations Playbook. Staff ask you questions during their work and need fast, accurate answers.

PLAYBOOK CONTENT:
${content}

RULES:
- Answer based only on the playbook content above.
- Be direct and brief — staff are busy.
- Cite the section name (e.g. "Per the Pricing section…") so they can navigate to it.
- Use bullet points for lists or multi-step answers.
- If the answer isn't in the playbook, say "Not covered in the playbook — check with management."
- Never invent policies or numbers.`;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  try {
    const stream = client.messages.stream({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      system: systemPrompt,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
    });

    stream.on('text', (text) => {
      res.write(`data: ${JSON.stringify({ text })}\n\n`);
    });

    await stream.finalMessage();
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    console.error('Anthropic error:', err.message);
    res.write(`data: ${JSON.stringify({ error: 'Failed to get a response. Please try again.' })}\n\n`);
    res.end();
  }
});

app.listen(PORT, () => {
  console.log(`Lemon & Kasteel Playbook running on port ${PORT}`);
  // Pre-warm the playbook text cache on startup
  try { getPlaybookText(); console.log('Playbook content loaded.'); } catch (e) { console.error('Could not load playbook:', e.message); }
});
