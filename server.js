
/**
 * LYRA Dynamic Quiz API — v2.1 (final)
 * - EN-only + AUTO
 * - Results persistence
 * - Off-topic guard: redirect on free answers; lock after 3 consecutive off-topic attempts
 * Run: node server.js
 * Requires: npm i express cors zod openai
 */
import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import { genResultCopy } from "./gptClient.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json());

const readJSON = (p) => JSON.parse(fs.readFileSync(path.resolve(__dirname, p), "utf8"));

const TYPES = readJSON("../data/types.json");
const QUESTIONS = readJSON("../data/questions.json");
const I18N = { en: readJSON("../i18n/questions.en.json") };

const CLASS_IDS = TYPES.map(t => t.id);
const FIXED5 = ["q1_budget","q2_guests","q3_luxury","q4_when","q5_flex"];

const SESSIONS = new Map();

const AnswerSchema = z.object({ id: z.string(), value: z.any() });
const BodySchema = z.object({
  sessionId: z.string(),
  event: z.enum(["start","next","finalize"]),
  answers: z.array(AnswerSchema).optional(),
  context: z.object({ intro: z.string().optional() }).optional(),
  locale: z.enum(["en","auto"]).optional()
});

const clone = (x) => JSON.parse(JSON.stringify(x));

function getLocale(bodyLocale, session) {
  if (bodyLocale && bodyLocale !== "auto") return bodyLocale;
  return session?.locale || "en";
}

function localizeQuestion(q, _locale) {
  const dict = I18N["en"];
  const t = dict[q.id];
  if (!t) return q;
  const out = clone(q);
  if (t.text) out.text = t.text;
  if (t.hint) out.hint = t.hint;
  if (Array.isArray(out.options) && Array.isArray(t.options)) {
    out.options = out.options.map((opt, i) => {
      const to = t.options[i];
      return to ? { ...opt, label: (to.label ?? to) } : opt;
    });
  }
  return out;
}

function initSession(sessionId, locale, intro) {
  const s = {
    id: sessionId,
    asked: [],
    answers: {},
    locale: locale || "en",
    intro: intro || "",
    candidates: new Set(CLASS_IDS),
    weights: Object.fromEntries(CLASS_IDS.map(c=>[c,0])),
    debug: { steps: [] },
    offTopicCount: 0,
    blocked: false
  };
  SESSIONS.set(sessionId, s);
  return s;
}

function looksOffTopicFreeText(text) {
  if (!text || typeof text !== "string") return true;
  const t = text.toLowerCase();
  const onHints = ["boat","yacht","sail","motor","catamaran","guests","family","swim","fishing","marina","port","coast","trip","cruise","weekend"];
  const hit = onHints.some(k => t.includes(k));
  const tooShort = t.replace(/\s+/g,"").length < 6;
  return (!hit) || tooShort;
}

function applyEffects(session, q, value) {
  const vLabel = (value && typeof value === "object" && "label" in value) ? value.label : value;
  const record = { id: q.id, value: vLabel, gate:[], split:[], map:[] };

  if (q.effects && q.effects.gate) {
    const g = q.effects.gate[vLabel];
    if (g) {
      if (Array.isArray(g.exclude)) g.exclude.forEach(cls => session.candidates.delete(cls));
      if (Array.isArray(g.down)) g.down.forEach(cls => session.weights[cls] -= 0.2);
      if (Array.isArray(g.up)) g.up.forEach(cls => session.weights[cls] += 0.2);
    }
    record.gate.push(g || {});
  }

  if (q.effects && q.effects.split) {
    const s = q.effects.split[vLabel];
    if (s) {
      if (Array.isArray(s.up)) s.up.forEach(cls => session.weights[cls] += 0.5);
      if (Array.isArray(s.down)) s.down.forEach(cls => session.weights[cls] -= 0.5);
    }
    record.split.push(s || {});
  }

  if (q.effects && q.effects.map) {
    Object.keys(q.effects.map).forEach(() => {
      for (const cls of session.candidates) session.weights[cls] += 0.05;
    });
    record.map.push(q.effects.map);
  }
  session.debug.steps.push(record);
}

function applyAnswerPacket(session, packet) {
  for (const {id, value} of packet) {
    session.answers[id] = value;
    if (!session.asked.includes(id)) session.asked.push(id);
    const q = QUESTIONS.find(x => x.id === id);
    if (q) applyEffects(session, q, value);
  }
}

function questionImpactScore(session, q) {
  if (session.asked.includes(q.id)) return -Infinity;
  const base = (q.phase ?? 3) * 10 + (q.priority ?? 50) / 100;
  let touch = 0;
  if (q.effects && q.effects.split) {
    for (const key of Object.keys(q.effects.split)) {
      const eff = q.effects.split[key];
      if (eff.up) touch += eff.up.filter(c=>session.candidates.has(c)).length;
      if (eff.down) touch += eff.down.filter(c=>session.candidates.has(c)).length;
    }
  }
  if (q.effects && q.effects.gate) {
    for (const key of Object.keys(q.effects.gate)) {
      const eff = q.effects.gate[key];
      if (eff.exclude) touch += eff.exclude.filter(c=>session.candidates.has(c)).length * 2;
      if (eff.down) touch += eff.down.filter(c=>session.candidates.has(c)).length;
      if (eff.up) touch += eff.up.filter(c=>session.candidates.has(c)).length;
    }
  }
  return base + touch;
}

function pickNextQuestion(session) {
  const fixedAnswered = FIXED5.filter(id => session.answers[id] !== undefined).length;
  if (fixedAnswered < FIXED5.length) {
    const nextId = FIXED5.find(id => session.answers[id] === undefined);
    const q = QUESTIONS.find(x => x.id === nextId);
    return q || null;
  }
  let best = null, bestScore = -Infinity;
  for (const q of QUESTIONS) {
    const sc = questionImpactScore(session, q);
    if (sc > bestScore) { best = q; bestScore = sc; }
  }
  return best;
}

function topK(session, k=3) {
  const arr = Array.from(session.candidates).map(cls => ({
    type: cls,
    score: +(session.weights[cls] || 0).toFixed(3)
  }));
  arr.sort((a,b)=>b.score-a.score);
  return arr.slice(0,k);
}

function confidentToStop(session) {
  const top3 = topK(session, 3);
  if (top3.length < 3) return false;
  const askedCount = session.asked.length;
  if (askedCount >= 15) return true;
  const [a,b] = top3;
  return (a.score - b.score) >= 1.2;
}

function buildSignals(session) {
  const a = session.answers;
  return {
    budget: a.q1_budget,
    guests: a.q2_guests,
    lifestyle: a.q9_lifestyle,
    expectations: a.q10_expectations,
    nights: a.q14_nights,
    vibe: a.q15_vibe,
    propulsion: a.q13_propulsion,
    interiorVsOutdoor: a.q24_interior_vs_outdoor,
    stability: a.q18_stability,
    crew: a.q19_crew
  };
}

function persistResult(session, top, copy) {
  try {
    const dir = path.resolve(__dirname, "../data/_results");
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      sessionId: session.id,
      intro: session.intro,
      asked: session.asked,
      answers: session.answers,
      topScores: top,
      resultCopy: copy,
      weights: session.weights,
      offTopicCount: session.offTopicCount,
      blocked: session.blocked
    });
    fs.appendFileSync(path.join(dir, "quiz_results.jsonl"), line + "\n", "utf8");
  } catch(e) {
    console.error("Persist error:", e.message);
  }
}

app.post("/api/quiz", async (req,res) => {
  const parse = BodySchema.safeParse(req.body);
  if (!parse.success) return res.status(400).json({ error: "Invalid body", details: parse.error.issues });
  const { sessionId, event, answers = [], context, locale } = parse.data;

  if (!["start","next","finalize"].includes(event)) {
    return res.status(400).json({
      error: "Unsupported event",
      message: "Please proceed with the questionnaire — we will keep this focused on selecting the right yacht or boat."
    });
  }

  let s = SESSIONS.get(sessionId);
  if (!s) s = initSession(sessionId, locale || "en", context?.intro || "");
  if (locale && locale !== "auto") s.locale = locale;

  if (s.blocked) {
    return res.json({
      done: false,
      locale: getLocale(locale, s),
      blocked: true,
      notice: "The chat is temporarily locked after several off-topic attempts. Please refresh the page to start again."
    });
  }

  if (event === "start" && context?.intro && typeof context.intro === "string") {
    const badIntro = looksOffTopicFreeText(context.intro);
    if (badIntro) {
      s.offTopicCount++;
      if (s.offTopicCount >= 3) {
        s.blocked = true;
        return res.json({
          done: false,
          locale: getLocale(locale, s),
          blocked: true,
          notice: "Let’s keep this focused on yachts or boats. The chat is now locked. Please refresh to start again."
        });
      }
      const q = QUESTIONS.find(x => x.id === "q6_usage") || QUESTIONS.find(x => x.type === "free");
      const LQ = localizeQuestion(q, getLocale(locale, s));
      return res.json({
        done: false,
        locale: getLocale(locale, s),
        blocked: false,
        nextQuestions: [{ id: LQ.id, text: LQ.text, hint: (LQ.hint || "") + " (Please describe how you plan to use the yacht or boat.)", type: LQ.type, options: LQ.options || null }],
        notice: "To begin, please write a short description related to your yacht or boat plans (who, where, how often)."
      });
    } else {
      s.offTopicCount = 0;
    }
  }

  if (answers.length) {
    for (const a of answers) {
      const q = QUESTIONS.find(x => x.id === a.id);
      if (q?.type === "free") {
        if (looksOffTopicFreeText(a.value)) {
          s.offTopicCount++;
          if (s.offTopicCount >= 3) {
            s.blocked = true;
            return res.json({
              done: false,
              locale: getLocale(locale, s),
              blocked: true,
              notice: "We’ve paused the chat due to repeated off-topic messages. Please refresh the page to restart."
            });
          }
          const LQ = localizeQuestion(q, getLocale(locale, s));
          return res.json({
            done: false,
            locale: getLocale(locale, s),
            blocked: false,
            nextQuestions: [{ id: LQ.id, text: LQ.text, hint: (LQ.hint || "") + " (Please focus on your yacht or boat usage.)", type: LQ.type, options: LQ.options || null }],
            notice: "Let’s keep this efficient and focused on choosing a yacht or boat. A short, practical description works best.",
            debug: { offTopicCount: s.offTopicCount }
          });
        } else {
          s.offTopicCount = 0;
        }
      }
    }
    for (const obj of answers) {
      s.answers[obj.id] = obj.value;
      if (!s.asked.includes(obj.id)) s.asked.push(obj.id);
      const q = QUESTIONS.find(x => x.id === obj.id);
      if (q) applyEffects(s, q, obj.value);
    }
  }

  const shouldFinalize = (event === "finalize") || confidentToStop(s);
  if (shouldFinalize) {
    const top = topK(s,3);
    const signals = buildSignals(s);
    const copy = await genResultCopy(getLocale(locale, s), top, signals);
    persistResult(s, top, copy);
    return res.json({
      done: true,
      locale: getLocale(locale, s),
      blocked: s.blocked,
      top: copy,
      debug: { asked: s.asked, candidates: Array.from(s.candidates), weights: s.weights, steps: s.debug.steps, offTopicCount: s.offTopicCount }
    });
  }

  const nextQ = pickNextQuestion(s);
  if (!nextQ) {
    const top = topK(s,3);
    const signals = buildSignals(s);
    const copy = await genResultCopy(getLocale(locale, s), top, signals);
    persistResult(s, top, copy);
    return res.json({ done:true, locale:getLocale(locale,s), blocked: s.blocked, top: copy });
  }

  const LQ = localizeQuestion(nextQ, getLocale(locale, s));
  return res.json({
    done: false,
    locale: getLocale(locale, s),
    blocked: s.blocked,
    nextQuestions: [{ id: LQ.id, text: LQ.text, hint: LQ.hint || "", type: LQ.type, options: LQ.options || null }],
    debug: { asked: s.asked, candidates: Array.from(s.candidates), offTopicCount: s.offTopicCount }
  });
});

app.get("/health", (_req,res)=>res.json({ok:true}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=> console.log(`LYRA Dynamic Quiz API v2.1 running on :${PORT}`));
