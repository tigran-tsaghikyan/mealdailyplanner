// The app's promise: one adult cooks breakfast, lunch and dinner in ONE session
// of at most this many minutes. Keep in sync with DailyPlan.sessionLimitMinutes.
const SESSION_LIMIT_MINUTES = 30;
// Only retry when the first attempt was quick: the app gives up after 25 s.
const RETRY_IF_FIRST_ATTEMPT_UNDER_MS = 10000;

async function requestPlan(systemPrompt, userPrompt) {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      input: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.85,
      max_output_tokens: 2000,
      text: { format: { type: 'json_object' } }
    })
  });

  if (!response.ok) {
    const err = await response.text();
    const error = new Error('OpenAI request failed');
    error.details = err;
    error.upstream = true;
    throw error;
  }

  const data = await response.json();
  return JSON.parse(data.output[0].content[0].text);
}

// Returns null when the plan is usable, otherwise the reason it is not.
function planProblem(content) {
  const meals = ['breakfast', 'lunch', 'dinner'];
  for (const name of meals) {
    const meal = content && content[name];
    if (!meal || !Array.isArray(meal.steps) || !Array.isArray(meal.ingredients)) {
      return `missing or malformed ${name}`;
    }
    const minutes = meal.prepTimeMinutes;
    if (!Number.isInteger(minutes) || minutes < 1) {
      return `${name} has an invalid prepTimeMinutes`;
    }
  }
  const total = meals.reduce((sum, name) => sum + content[name].prepTimeMinutes, 0);
  if (total > SESSION_LIMIT_MINUTES) {
    return `session is ${total} min, over the ${SESSION_LIMIT_MINUTES}-minute limit`;
  }
  return null;
}

export default async function handler(req, res) {
  // Only POST allowed
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Validate app secret (prevents abuse if URL is discovered)
  const appSecret = req.headers['x-app-secret'];
  if (!appSecret || appSecret !== process.env.APP_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const {
    familyMembers = [],
    allergies = [],
    availableIngredients = [],
    mealPreferences = '',
    date = new Date().toDateString()
  } = req.body;

  // Build family description
  const familyDesc = familyMembers
    .map(m => `${m.name} (${m.isChild ? 'child' : 'adult'})`)
    .join(', ');

  const allergyDesc = allergies.length > 0
    ? `Allergies/restrictions: ${allergies.join(', ')}.`
    : 'No known allergies.';

  const ingredientDesc = availableIngredients.length > 0
    ? `Preferred ingredients to use: ${availableIngredients.join(', ')}.`
    : 'No specific ingredient preferences.';

  const prefDesc = mealPreferences.trim().length > 0
    ? `Additional preferences: ${mealPreferences.trim()}`
    : '';

  const systemPrompt = `You are a professional meal planning assistant.
Generate a nutritious, varied, and practical daily meal plan for a family.
One adult cooks all three meals back to back in a single cooking session that must take ${SESSION_LIMIT_MINUTES} minutes or less in total.
Always return ONLY valid JSON — no markdown, no extra text.`;

  const userPrompt = `Create a daily meal plan for: ${familyDesc}.
${allergyDesc}
${ingredientDesc}
${prefDesc}
Date: ${date}

Return JSON in exactly this structure:
{
  "breakfast": {
    "title": "Meal name",
    "ingredients": [
      { "name": "ingredient name", "baseGrams": 100, "unit": "g" }
    ],
    "steps": ["Step 1 instruction", "Step 2 instruction"],
    "prepTimeMinutes": 15
  },
  "lunch": { ... same structure ... },
  "dinner": { ... same structure ... }
}

Rules:
- Each meal must have 4-7 ingredients
- Each meal must have 3-5 cooking steps
- ONE adult cooks breakfast, lunch and dinner in a single session. The three prepTimeMinutes values added together MUST be ${SESSION_LIMIT_MINUTES} or less (for example 8 + 10 + 12 = 30)
- prepTimeMinutes is the honest hands-on time for that meal (whole minutes, 5-15 each); choose quick recipes so the total fits
- Prefer ingredients shared across the meals (e.g. one pot of rice, vegetables chopped once) to save time
- Vary the meals — do not repeat proteins or cuisines
- Respect all allergies strictly
- Use metric units (g, ml, tbsp, tsp, pieces)`;

  try {
    const startedAt = Date.now();
    let content = await requestPlan(systemPrompt, userPrompt);
    let problem = planProblem(content);

    if (problem && Date.now() - startedAt < RETRY_IF_FIRST_ATTEMPT_UNDER_MS) {
      console.warn('Retrying plan:', problem);
      const retryPrompt = `${userPrompt}

Your previous answer was rejected because the ${problem}. Pick quicker meals so the total is ${SESSION_LIMIT_MINUTES} minutes or less.`;
      content = await requestPlan(systemPrompt, retryPrompt);
      problem = planProblem(content);
    }

    if (problem) {
      // The app treats any non-200 as "use the local planner", which always fits.
      console.warn('Rejected plan:', problem);
      return res.status(422).json({ error: `Plan rejected: ${problem}` });
    }

    return res.status(200).json(content);

  } catch (error) {
    if (error.upstream) {
      console.error('OpenAI error:', error.details);
      return res.status(502).json({ error: 'OpenAI request failed' });
    }
    console.error('Handler error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
