
import { GoogleGenAI } from '@google/genai';
import { HttpError } from '../middleware/auth.js';

const getAI = () => {
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    throw new HttpError(
      503,
      'AI is not configured. Add GEMINI_API_KEY to backend/.env and restart the server.'
    );
  }

  return new GoogleGenAI({ apiKey: key });
};

export async function askAI(system, user, { maxTokens = 2500 } = {}) {
  try {
    const ai = getAI();

    const response = await ai.models.generateContent({
      model: process.env.AI_MODEL || 'gemini-2.5-flash',
      contents: user,
      config: {
        systemInstruction: system,
        maxOutputTokens: maxTokens,
      },
    });

    return response.text || '';
  } catch (error) {
    if (error instanceof HttpError) throw error;

    console.error('Gemini error:', error);
    throw new HttpError(
      502,
      'Gemini AI service failed. Check your API key, model name and API usage limits.'
    );
  }
}

export async function askAIJson(system, user, opts) {
  const text = await askAI(
    system + '\nRespond with a single valid JSON object only. No markdown fences, no commentary.',
    user,
    opts
  );

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');

  if (start === -1 || end === -1) {
    throw new HttpError(502, 'AI returned an unreadable response. Please try again.');
  }

  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new HttpError(502, 'AI returned malformed JSON. Please try again.');
  }
}

export const aiEnabled = () => Boolean(process.env.GEMINI_API_KEY);
