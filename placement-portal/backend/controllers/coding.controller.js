import CodingQuestion from '../models/CodingQuestion.js';
import CodingSubmission from '../models/CodingSubmission.js';
import { asyncHandler, HttpError } from '../middleware/auth.js';
import { studentStats } from '../utils/stats.js';
import { askAIJson, aiEnabled } from '../services/ai.js';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');


export const list = asyncHandler(async (req, res) => {
  const { difficulty, topic, search, status } = req.query;
  const q = {};

  if (difficulty) q.difficulty = difficulty;
  if (topic) q.topic = topic;
  if (search) q.title = new RegExp(esc(search), 'i');

  const [questions, subs, topics] = await Promise.all([
    CodingQuestion.find(q)
      .select('-testCases')
      .sort({ topic: 1, difficulty: 1, title: 1 }),

    CodingSubmission.find({ user: req.user._id }),

    CodingQuestion.distinct('topic'),
  ]);

  const map = new Map(
    subs.map((s) => [String(s.question), s.status])
  );

  let items = questions.map((x) => ({
    ...x.toObject(),
    status: map.get(String(x._id)) || 'todo',
  }));

  if (status) {
    items = items.filter((i) => i.status === status);
  }

  res.json({ items, topics: topics.sort() });
});


export const submit = asyncHandler(async (req, res) => {
  const { status, language, code, notes } = req.body;
  if (!['attempted', 'solved'].includes(status)) throw new HttpError(400, 'status must be attempted or solved');
  const question = await CodingQuestion.findById(req.params.id);
  if (!question) throw new HttpError(404, 'Question not found');
  const update = { status, language, code, notes };
  if (status === 'solved') update.solvedAt = new Date();
  const sub = await CodingSubmission.findOneAndUpdate({ user: req.user._id, question: question._id }, update, { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true });
  res.json({ submission: sub });
});

export const unmark = asyncHandler(async (req, res) => {
  await CodingSubmission.findOneAndDelete({ user: req.user._id, question: req.params.id });
  res.json({ message: 'Progress cleared' });
});

export const progress = asyncHandler(async (req, res) => {
  const stats = await studentStats(req.user._id);
  res.json({ coding: stats.coding, weakTopics: stats.weakAreas.coding });
});

export const recommendations = asyncHandler(async (req, res) => {
  const stats = await studentStats(req.user._id);
  const done = new Set((await CodingSubmission.find({ user: req.user._id, status: 'solved' }).select('question')).map((s) => String(s.question)));
  const weak = stats.weakAreas.coding;
  const all = await CodingQuestion.find();
  const rank = { Easy: 0, Medium: 1, Hard: 2 };
  const pool = all.filter((q) => !done.has(String(q._id)));
  const inWeak = pool.filter((q) => weak.includes(q.topic)).sort((a, b) => rank[a.difficulty] - rank[b.difficulty]);
  const rest = pool.filter((q) => !weak.includes(q.topic)).sort((a, b) => rank[a.difficulty] - rank[b.difficulty]);
  const items = [...inWeak, ...rest].slice(0, 6).map((q) => ({ ...q.toObject(), reason: weak.includes(q.topic) ? `Weak topic: ${q.topic}` : 'Next unsolved question' }));
  res.json({ weakTopics: weak, items });
});


export const generate = asyncHandler(async (req, res) => {
  if (!aiEnabled()) {
    throw new HttpError(503, 'AI is not configured.');
  }

  const {
    topic = 'Arrays',
    difficulty = 'Easy',
    count = 3,
  } = req.body;

  const allowedDifficulties = ['Easy', 'Medium', 'Hard'];

  if (typeof topic !== 'string' || !topic.trim() || topic.length > 60) {
    throw new HttpError(400, 'Please provide a valid topic.');
  }

  if (!allowedDifficulties.includes(difficulty)) {
    throw new HttpError(400, 'Invalid difficulty.');
  }

  if (![1, 3, 5].includes(count)) {
    throw new HttpError(400, 'Question count must be 1, 3 or 5.');
  }

  const generated = await askAIJson(
    `You are an expert coding interview question creator for Indian campus placements.

Return one valid JSON object:
{
  "questions": [
    {
      "title": "Problem title",
      "description": "Complete problem statement, including exact input and output format",
      "difficulty": "Easy",
      "topic": "Arrays",
      "hints": ["Useful hint"],
      "examples": [
        {
          "input": "Sample input",
          "output": "Expected output"
        }
      ],
      "testCases": [
        {
          "input": "Test input",
          "expectedOutput": "Correct expected output"
        },
        {
          "input": "Another test input",
          "expectedOutput": "Correct expected output"
        },
        {
          "input": "Edge case input",
          "expectedOutput": "Correct expected output"
        }
      ]
    }
  ]
}

Rules:
- Generate exactly the requested number of original questions.
- Match the requested topic and difficulty.
- Make questions suitable for campus placement interviews.
- Include a clear problem statement and at least one example.
- Clearly specify the input and output format so programs can be tested.
- Include exactly 3 test cases per question.
- Include normal, boundary and edge-case inputs.
- Calculate every expected output carefully and correctly.
- Test cases must follow the input/output format in the problem statement.
- Include useful hints without revealing the full solution.
- Do not copy proprietary question banks.
- Return valid JSON only.`,
    `Generate ${count} original coding questions.
Topic: ${topic.trim()}
Difficulty: ${difficulty}`,
    { maxTokens: 6500 }
  );

  if (
    !generated ||
    !Array.isArray(generated.questions) ||
    generated.questions.length !== count
  ) {
    throw new HttpError(502, 'AI generated an invalid set of questions. Please try again.');
  }

  const valid = generated.questions.every((q) =>
    typeof q.title === 'string' &&
    q.title.trim() &&
    typeof q.description === 'string' &&
    q.description.trim() &&
    q.difficulty === difficulty &&
    typeof q.topic === 'string' &&
    Array.isArray(q.hints) &&
    q.hints.every((h) => typeof h === 'string') &&
    Array.isArray(q.examples) &&
    q.examples.length > 0 &&
    q.examples.every((e) =>
      typeof e.input === 'string' &&
      typeof e.output === 'string'
    ) &&
    Array.isArray(q.testCases) &&
    q.testCases.length === 3 &&
    q.testCases.every((t) =>
      typeof t.input === 'string' &&
      typeof t.expectedOutput === 'string'
    )
  );

  if (!valid) {
    throw new HttpError(502, 'AI generated invalid questions or test cases. Please try again.');
  }

  const questions = await CodingQuestion.insertMany(generated.questions);

  res.status(201).json({
    message: 'Coding questions and test cases generated successfully.',
    count: questions.length,
  });
});




export const runCode = asyncHandler(async (req, res) => {
  const { language, code, input = '', questionId } = req.body;

  const compilers = {
    python: 'python-3.14',
    java: 'openjdk-25',
    cpp: 'g++-15',
    javascript: 'nodejs-24',
  };

  if (!compilers[language]) {
    throw new HttpError(400, 'Unsupported programming language.');
  }

  if (typeof code !== 'string' || !code.trim() || code.length > 20000) {
    throw new HttpError(400, 'Please enter valid code (maximum 20,000 characters).');
  }

  if (typeof input !== 'string' || input.length > 10000) {
    throw new HttpError(400, 'Invalid program input.');
  }

  // Find test cases when a coding question is selected.
  let testCases = null;

  if (questionId) {
    const question = await CodingQuestion.findById(questionId);

    if (!question) {
      throw new HttpError(404, 'Coding question not found.');
    }

    testCases = question.testCases?.length
      ? question.testCases.map((t) => ({
          input: t.input,
          expectedOutput: t.expectedOutput,
        }))
      : question.examples?.map((e) => ({
          input: e.input,
          expectedOutput: e.output,
        }));

    if (!testCases?.length) {
      throw new HttpError(400, 'No test cases are available for this question.');
    }
  }

  // Normalise whitespace before comparing outputs.
  const normalise = (value) =>
    String(value ?? '').replace(/\r\n/g, '\n').trim();

  // Run the program against one input.
  const execute = async (programInput) => {
    let response;

    try {
      response = await fetch(
        'https://api.onlinecompiler.io/api/guest/run-code/',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            compiler: compilers[language],
            code,
            input: programInput,
          }),
          signal: AbortSignal.timeout(15000),
        }
      );
    } catch {
      throw new HttpError(502, 'Code execution service is unavailable. Please try again.');
    }

    let result;

    try {
      result = await response.json();
    } catch {
      throw new HttpError(502, 'Invalid response from code execution service.');
    }

    if (!response.ok) {
      throw new HttpError(502, 'Code execution service is temporarily unavailable.');
    }


    
    return result;
  };

  // If no question is selected, run with the student's custom input.
  if (!questionId) {
    const result = await execute(input);

    return res.json({
      mode: 'run',
      output: result.output || '',
      error: result.error || '',
      status: result.status || '',
      exitCode: result.exit_code ?? null,
      time: result.time || null,
    });
  }

  // Automatic judging.
 const testResults = [];
let hasRuntimeError = false;

  for (let i = 0; i < testCases.length; i++) {
    const test = testCases[i];
    const result = await execute(test.input);

    const failedExecution =
      Boolean(result.error) ||
      (result.exit_code !== undefined &&
        result.exit_code !== null &&
        Number(result.exit_code) !== 0);

    if (failedExecution) {
      hasRuntimeError = true;
    }

    const passed =
      !failedExecution &&
      normalise(result.output) === normalise(test.expectedOutput);

    testResults.push({
  testCase: i + 1,
  passed,
  status: failedExecution
    ? 'Runtime Error'
    : passed
      ? 'Passed'
      : 'Failed',
  error: result.error || '',
  output: result.output || '',
  exitCode: result.exit_code ?? null,
});
  }

  const passedCount = testResults.filter((t) => t.passed).length;

  const verdict =
    passedCount === testCases.length
      ? 'Accepted'
      : hasRuntimeError
        ? 'Runtime Error'
        : 'Wrong Answer';

  res.json({
    mode: 'judge',
    verdict,
    passed: passedCount,
    total: testCases.length,
    testResults,
  });
});
