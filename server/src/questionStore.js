// ==========================================================================
// ENGLISH FIGHTER — Server Question Store
// Loads all 8 category files from js/questions/*.js into server RAM.
// Clients never receive `correct` or `tip` before a question resolves.
// ==========================================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CATEGORY_FILES = [
  'grammar.js',
  'idioms.js',
  'phrasal.js',
  'vocabulary.js',
  'collocations.js',
  'confusing.js',
  'prepositions.js',
  'synonyms.js'
];

const DIFFICULTY_PRESETS = {
  all: ['easy', 'medium', 'hard'],
  easy_medium: ['easy', 'medium'],
  medium_hard: ['medium', 'hard'],
  hard: ['hard']
};

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

class QuestionStore {
  constructor() {
    this.byCategory = new Map();
    this.allQuestions = [];
    this.sourceDir = null;
    this.load();
  }

  _resolveQuestionsDir() {
    const candidates = [
      process.env.QUESTIONS_DIR ? path.resolve(process.env.QUESTIONS_DIR) : null,
      path.resolve(__dirname, '../../js/questions'),
      path.resolve(__dirname, '../questions')
    ].filter(Boolean);

    for (const dir of candidates) {
      if (fs.existsSync(dir) && fs.existsSync(path.join(dir, 'grammar.js'))) {
        return dir;
      }
    }
    throw new Error(`Could not locate question files directory. Tried: ${candidates.join(', ')}`);
  }

  load() {
    this.byCategory.clear();
    this.allQuestions = [];
    this.sourceDir = this._resolveQuestionsDir();

    const sandbox = {
      window: {
        QuestionBank: {
          register: (catId, list) => {
            if (!Array.isArray(list)) return;
            const normalized = list
              .filter((q) => q && Array.isArray(q.options) && q.options.length === 4 && typeof q.correct === 'number')
              .map((q) => ({
                id: String(q.id),
                category: String(catId),
                level: String(q.level || 'medium'),
                format: String(q.format || 'fill_blank'),
                task: String(q.task || 'Choose the best answer:'),
                prompt: String(q.prompt || ''),
                options: q.options.map((o) => String(o)),
                correct: q.correct,
                tip: String(q.tip || '')
              }));
            this.byCategory.set(catId, normalized);
          }
        }
      }
    };

    const ctx = vm.createContext(sandbox);

    for (const fileName of CATEGORY_FILES) {
      const fullPath = path.join(this.sourceDir, fileName);
      if (!fs.existsSync(fullPath)) continue;
      const code = fs.readFileSync(fullPath, 'utf8');
      vm.runInContext(code, ctx, { filename: fileName, timeout: 3000 });
    }

    for (const list of this.byCategory.values()) {
      this.allQuestions.push(...list);
    }
  }

  totalCount() {
    return this.allQuestions.length;
  }

  getCategoryCounts() {
    const out = {};
    for (const [cat, list] of this.byCategory.entries()) {
      out[cat] = list.length;
    }
    return out;
  }

  getAllowedLevels(preset) {
    return DIFFICULTY_PRESETS[preset] || DIFFICULTY_PRESETS.all;
  }

  getPool(difficultyPreset = 'all') {
    const allowed = this.getAllowedLevels(difficultyPreset);
    const filtered = this.allQuestions.filter((q) => allowed.includes(q.level));
    return filtered.length >= 20 ? filtered.slice() : this.allQuestions.slice();
  }

  prepareQuestion(raw) {
    const tagged = raw.options.map((text, idx) => ({
      text,
      isCorrect: idx === raw.correct
    }));
    shuffleInPlace(tagged);
    return {
      publicQuestion: {
        id: raw.id,
        category: raw.category,
        format: raw.format,
        task: raw.task,
        prompt: raw.prompt,
        options: tagged.map((t) => t.text)
      },
      correctIndex: tagged.findIndex((t) => t.isCorrect),
      tip: raw.tip
    };
  }
}

module.exports = {
  QuestionStore,
  DIFFICULTY_PRESETS,
  shuffleInPlace
};
