import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isUnderRoot } from './security.mjs';

const IS_WIN = process.platform === 'win32';
const MAX_GITIGNORE_BYTES = 1024 * 1024; // 1 MiB 安全上限
const MAX_CACHE_ENTRIES = 256;

// 按 (filePath) 缓存解析后的规则，自动根据 mtimeMs + size 失效
const parsedFileCache = new Map();

function escapeRegexChar(ch) {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * 剥离行尾未转义的空白字符（符合 gitignore(5) 规范）
 */
function trimTrailingUnescapedSpaces(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
    let slashCount = 0;
    let j = end - 2;
    while (j >= 0 && line[j] === '\\') {
      slashCount += 1;
      j -= 1;
    }
    if (slashCount % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

/**
 * 将单个 gitignore glob 模式转为正则字符串（不含首尾 ^$）
 */
function globToRegexBody(pattern) {
  let out = '';
  let i = 0;
  const len = pattern.length;

  while (i < len) {
    const ch = pattern[i];

    // 处理反斜杠转义
    if (ch === '\\') {
      if (i + 1 < len) {
        out += escapeRegexChar(pattern[i + 1]);
        i += 2;
      } else {
        out += '\\\\';
        i += 1;
      }
      continue;
    }

    // 处理双星号 **
    if (ch === '*' && pattern[i + 1] === '*') {
      const prevSlash = i === 0 || pattern[i - 1] === '/';
      const nextSlash = i + 2 < len && pattern[i + 2] === '/';
      const atEnd = i + 2 === len;

      if (prevSlash && nextSlash) {
        // **/ 匹配零或多级目录
        out += '(?:.*/)?';
        i += 3;
        continue;
      }
      if (prevSlash && atEnd) {
        // 末尾的 /** 或单独 **
        out += '.*';
        i += 2;
        continue;
      }
      // 其余位置的 ** 退化为任意字符
      out += '.*';
      i += 2;
      continue;
    }

    if (ch === '*') {
      out += '[^/]*';
      i += 1;
      continue;
    }

    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }

    // 字符类 [...]（支持 [!a-z] 否定写法）
    if (ch === '[') {
      let j = i + 1;
      let cls = '[';
      if (j < len && (pattern[j] === '!' || pattern[j] === '^')) {
        cls += '^';
        j += 1;
      }
      if (j < len && pattern[j] === ']') {
        cls += '\\]';
        j += 1;
      }
      let closed = false;
      while (j < len) {
        const c = pattern[j];
        if (c === '\\' && j + 1 < len) {
          cls += `\\${pattern[j + 1]}`;
          j += 2;
          continue;
        }
        if (c === ']') {
          cls += ']';
          j += 1;
          closed = true;
          break;
        }
        if (c === '/') {
          // gitignore 字符类不匹配路径分隔符
          j += 1;
          continue;
        }
        cls += c;
        j += 1;
      }
      if (closed) {
        out += cls;
        i = j;
        continue;
      }
      out += '\\[';
      i += 1;
      continue;
    }

    out += escapeRegexChar(ch);
    i += 1;
  }

  return out;
}

/**
 * 解析 .gitignore 文本为规则列表
 * @param {string} content
 * @param {string} baseRelPosix 该 .gitignore 相对仓库根目录的 POSIX 目录路径（根目录为 ''）
 */
export function parseGitignoreContent(content, baseRelPosix = '') {
  const rules = [];
  if (!content || typeof content !== 'string') return rules;

  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const flags = IS_WIN ? 'i' : '';

  for (const rawLine of lines) {
    const trimmed = trimTrailingUnescapedSpaces(rawLine);
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) continue;

    let pattern = trimmed;
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;

    let dirOnly = false;
    if (pattern.endsWith('/') && !pattern.endsWith('\\/')) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
    }
    if (!pattern) continue;

    // 只要去掉末尾 / 后仍包含 /，规则即锚定到当前 .gitignore 所在目录
    let anchored = false;
    if (pattern.startsWith('/')) {
      anchored = true;
      pattern = pattern.slice(1);
    } else if (pattern.includes('/')) {
      anchored = true;
    }
    if (!pattern) continue;

    const body = globToRegexBody(pattern);
    let regex;
    try {
      regex = anchored
        ? new RegExp(`^${body}$`, flags)
        : new RegExp(`(?:^|/)${body}$`, flags);
    } catch {
      continue;
    }

    rules.push({
      negated,
      dirOnly,
      anchored,
      baseRel: baseRelPosix,
      regex,
    });
  }

  return rules;
}

function loadRulesForFile(filePath, rootReal, baseRelPosix) {
  if (!existsSync(filePath)) return [];
  try {
    const lst = lstatSync(filePath);
    let targetPath = filePath;
    if (lst.isSymbolicLink()) {
      targetPath = realpathSync(filePath);
      if (!isUnderRoot(targetPath, rootReal)) return [];
    }
    const st = statSync(targetPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_GITIGNORE_BYTES) return [];

    const cached = parsedFileCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.baseRel === baseRelPosix) {
      return cached.rules;
    }

    const content = readFileSync(targetPath, 'utf8');
    const rules = parseGitignoreContent(content, baseRelPosix);
    if (parsedFileCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = parsedFileCache.keys().next().value;
      if (oldestKey !== undefined) parsedFileCache.delete(oldestKey);
    }
    parsedFileCache.set(filePath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      baseRel: baseRelPosix,
      rules,
    });
    return rules;
  } catch {
    return [];
  }
}

/**
 * 为指定工作区根目录创建 .gitignore 匹配器（支持根目录 .git/info/exclude 与多级嵌套 .gitignore）
 */
export function createGitignoreMatcher(rootPath) {
  let rootReal = rootPath;
  try {
    rootReal = realpathSync(rootPath);
  } catch {}

  const dirRulesCache = new Map(); // baseRelPosix -> Rule[]
  const dirIgnoredMemo = new Map(); // relDirPosix -> boolean

  // 加载仓库根级别的 .git/info/exclude（如果存在）
  const excludeRules = loadRulesForFile(join(rootReal, '.git', 'info', 'exclude'), rootReal, '');

  const getRulesAtDir = (baseRelPosix) => {
    if (dirRulesCache.has(baseRelPosix)) return dirRulesCache.get(baseRelPosix);
    const dirAbs = baseRelPosix ? join(rootReal, ...baseRelPosix.split('/')) : rootReal;
    const rules = loadRulesForFile(join(dirAbs, '.gitignore'), rootReal, baseRelPosix);
    dirRulesCache.set(baseRelPosix, rules);
    return rules;
  };

  const evaluateDirect = (relPosix, isDir) => {
    const parts = relPosix.split('/');
    // 收集从根到直接父目录的所有适用规则（含 .git/info/exclude）
    let ignored = false;

    const applyRules = (rules, baseRel) => {
      const subRel = baseRel ? relPosix.slice(baseRel.length + 1) : relPosix;
      if (!subRel) return;
      for (const rule of rules) {
        if (rule.dirOnly && !isDir) continue;
        if (rule.regex.test(subRel)) {
          ignored = !rule.negated;
        }
      }
    };

    if (excludeRules.length > 0) {
      applyRules(excludeRules, '');
    }

    // 根 .gitignore
    const rootRules = getRulesAtDir('');
    if (rootRules.length > 0) {
      applyRules(rootRules, '');
    }

    // 逐级嵌套子目录的 .gitignore
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      const subRules = getRulesAtDir(acc);
      if (subRules.length > 0) {
        applyRules(subRules, acc);
      }
    }

    return ignored;
  };

  const isDirIgnored = (dirRelPosix) => {
    if (!dirRelPosix) return false;
    if (dirIgnoredMemo.has(dirRelPosix)) return dirIgnoredMemo.get(dirRelPosix);
    const slashIdx = dirRelPosix.lastIndexOf('/');
    if (slashIdx !== -1) {
      const parentRel = dirRelPosix.slice(0, slashIdx);
      if (isDirIgnored(parentRel)) {
        dirIgnoredMemo.set(dirRelPosix, true);
        return true;
      }
    }
    const res = evaluateDirect(dirRelPosix, true);
    dirIgnoredMemo.set(dirRelPosix, res);
    return res;
  };

  return {
    /**
     * 判断相对路径是否被 .gitignore 忽略（父目录被忽略时子项自动继承为 true）
     */
    isIgnored(relPath, isDir = false) {
      const relPosix = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!relPosix || relPosix === '.') return false;

      if (isDir) {
        return isDirIgnored(relPosix);
      }

      const slashIdx = relPosix.lastIndexOf('/');
      if (slashIdx !== -1) {
        const parentRel = relPosix.slice(0, slashIdx);
        if (isDirIgnored(parentRel)) return true;
      }
      return evaluateDirect(relPosix, false);
    },
  };
}
