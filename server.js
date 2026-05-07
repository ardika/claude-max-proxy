// claude-max-proxy / server.js
//
// Express server that proxies requests from clients (mobile apps, web apps,
// scripts) to Anthropic Claude — authenticated via the OAuth token from
// `claude login` (Claude Code CLI), so the proxy uses your *Max plan* quota
// instead of pay-as-you-go API credits.
//
// Two endpoints are exposed:
//   - POST /v1/messages    — generic. Send a prompt, get text back.
//   - POST /parse-order    — example domain-specific endpoint (water-depot
//                            order parser). Use it as a template for your own
//                            structured-output endpoints.
//   - GET  /healthz        — liveness probe.
//
// All authenticated endpoints require:  Authorization: Bearer <PROXY_TOKEN>
//
// See README.md for deployment + Max-plan login instructions.

import express from 'express';
import { query } from '@anthropic-ai/claude-agent-sdk';

// ---------------------------------------------------------------------------
// Config

const TOKEN = process.env.PROXY_TOKEN;
if (!TOKEN) {
    console.error('FATAL: PROXY_TOKEN env var not set. Generate one with `openssl rand -hex 32`.');
    process.exit(1);
}

const DEFAULT_MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-4-5';
const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_PROMPT_BYTES = parseInt(process.env.MAX_PROMPT_BYTES || '65536', 10);

// ---------------------------------------------------------------------------
// App

const app = express();
app.use(express.json({ limit: '128kb' }));

// Auth middleware for every route except /healthz
app.use((req, res, next) => {
    if (req.path === '/healthz') return next();
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${TOKEN}`) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    next();
});

// ---------------------------------------------------------------------------
// Helpers

/**
 * Run a single-turn Claude query through the Agent SDK.
 * Returns the assistant's final text. Throws on errors.
 */
async function runClaude({ prompt, system, model, maxTurns = 1 }) {
    if (!prompt || typeof prompt !== 'string') {
        throw new Error('prompt (string) is required');
    }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
        throw new Error(`prompt exceeds MAX_PROMPT_BYTES=${MAX_PROMPT_BYTES}`);
    }

    const opts = {
        model: model || DEFAULT_MODEL,
        maxTurns,
        allowedTools: [], // pure text in/out — no tool calls
    };
    if (system) opts.systemPrompt = system;

    let resultText = '';
    const stream = query({ prompt, options: opts });
    for await (const msg of stream) {
        if (msg.type === 'result') {
            resultText = msg.result || '';
            break;
        }
    }
    if (!resultText) throw new Error('empty_response');
    return resultText;
}

function stripJsonFences(s) {
    s = s.trim();
    if (s.startsWith('```')) {
        const firstNl = s.indexOf('\n');
        if (firstNl > 0) s = s.substring(firstNl + 1);
        if (s.endsWith('```')) s = s.substring(0, s.length - 3);
        return s.trim();
    }
    return s;
}

// ---------------------------------------------------------------------------
// Routes

app.get('/healthz', (_req, res) => {
    res.json({ ok: true, model: DEFAULT_MODEL, ts: Date.now() });
});

/**
 * Generic Claude proxy.
 *
 * Body:
 *   {
 *     "prompt": "your full prompt as one string",
 *     "system": "optional system prompt",
 *     "model":  "claude-haiku-4-5" | "claude-sonnet-4-5" | ...,  // optional
 *     "maxTurns": 1   // optional, default 1
 *   }
 *
 * Response (200): { "text": "<assistant reply>" }
 * Response (4xx/5xx): { "error": "<kind>", "detail": "<msg>" }
 */
app.post('/v1/messages', async (req, res) => {
    const { prompt, system, model, maxTurns } = req.body || {};
    try {
        const text = await runClaude({ prompt, system, model, maxTurns });
        res.json({ text });
    } catch (err) {
        const msg = err.message || String(err);
        if (msg.includes('required') || msg.includes('exceeds')) {
            return res.status(400).json({ error: 'invalid_request', detail: msg });
        }
        console.error('[/v1/messages] error:', err);
        res.status(500).json({ error: 'claude_error', detail: msg });
    }
});

// ---------------------------------------------------------------------------
// Example domain-specific endpoint: WhatsApp order parser
//
// This is the endpoint used by the DAMIU POS Android app. It accepts the raw
// message + product/customer catalog and returns a structured order object.
// Use it as a template for your own structured-output endpoints — copy &
// adapt the prompt builder for your domain.

function buildOrderParserPrompt(senderName, senderPhone, message, products, customers) {
    const safe = (s) => (s || '').replace(/"/g, '\\"').replace(/\n/g, ' ');
    const parts = [];
    parts.push('Kamu adalah parser pesanan untuk depot air minum DAMIU.');
    parts.push('Tugas: ekstrak struktur pesanan dari pesan WhatsApp pelanggan.');
    parts.push('');
    parts.push('Daftar produk di depot:');
    if (!products || products.length === 0) {
        parts.push('(belum ada produk terdaftar)');
    } else {
        for (const p of products) {
            const harga = p.hargaJual ?? p.price ?? 0;
            parts.push(`- ${p.name} (Rp ${Math.round(harga)})`);
        }
    }
    parts.push('');
    if (customers && customers.length) {
        parts.push('Daftar pelanggan terdaftar (untuk match sender):');
        for (const cs of customers) parts.push(`- ${cs}`);
        parts.push('');
    }
    let line = `Sender: ${safe(senderName)}`;
    if (senderPhone) line += ` (${senderPhone})`;
    parts.push(line);
    parts.push(`Pesan: "${safe(message)}"`);
    parts.push('');
    parts.push('Output schema (JSON, WAJIB sesuai):');
    parts.push('{');
    parts.push('  "is_order": boolean,             // true kalau pesan adalah pesanan air/galon');
    parts.push('  "type": "JUAL" | "KEMBALI" | "JUAL_BOTOL",');
    parts.push('  "items": [{"product": string, "qty": int}],');
    parts.push('  "urgent": boolean,               // true kalau pelanggan minta cepat');
    parts.push('  "notes": string,                 // catatan tambahan singkat');
    parts.push('  "confidence": number             // 0..1, seberapa yakin parser');
    parts.push('}');
    parts.push('');
    parts.push('Aturan: kalau pesan TIDAK seperti pesanan (sapaan, basa-basi, complaint), set is_order=false dan items=[]. Pakai nama produk PERSIS dari daftar di atas kalau bisa di-match.');
    parts.push('');
    parts.push("PENTING: Output HANYA JSON murni saja — tanpa markdown (```json), tanpa penjelasan, tanpa text apapun di luar JSON. Karakter pertama harus '{' dan karakter terakhir harus '}'.");
    return parts.join('\n');
}

app.post('/parse-order', async (req, res) => {
    const { senderName, senderPhone, message, products, customers } = req.body || {};
    if (!message || typeof message !== 'string') {
        return res.status(400).json({ error: 'invalid_request', detail: 'message (string) is required' });
    }

    const prompt = buildOrderParserPrompt(senderName, senderPhone, message, products, customers);

    try {
        const startedAt = Date.now();
        const raw = await runClaude({ prompt });
        const cleaned = stripJsonFences(raw);

        let parsed;
        try {
            parsed = JSON.parse(cleaned);
        } catch (parseErr) {
            console.warn(`[parse-order] JSON parse failed, raw=${cleaned.slice(0, 200)}`);
            return res.status(502).json({
                error: 'json_parse_failed',
                detail: parseErr.message,
                raw: cleaned.slice(0, 500),
            });
        }

        const took = Date.now() - startedAt;
        console.log(`[parse-order] sender="${senderName}" took=${took}ms is_order=${parsed.is_order} confidence=${parsed.confidence}`);
        res.json(parsed);
    } catch (err) {
        console.error('[parse-order] error:', err);
        res.status(500).json({ error: 'claude_error', detail: err.message || String(err) });
    }
});

// ---------------------------------------------------------------------------
// Start

app.listen(PORT, () => {
    console.log(`claude-max-proxy listening on :${PORT} (default model=${DEFAULT_MODEL})`);
});
