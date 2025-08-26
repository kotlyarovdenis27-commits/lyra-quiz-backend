
// npm i openai
import OpenAI from "openai";
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

export async function genResultCopy(locale, top, signals) {
  const fs = await import('fs');
  const sys = fs.readFileSync('./docs/model_system_prompt.txt','utf8');
  const user = { locale, top, signals };
  const resp = await client.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.4,
    messages: [
      { role: "system", content: sys },
      { role: "user", content: JSON.stringify(user) }
    ]
  });
  const text = resp.choices[0]?.message?.content?.trim() || "[]";
  try { return JSON.parse(text); }
  catch { return []; }
}
