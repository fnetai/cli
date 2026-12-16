import { styleText } from 'node:util';

const LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  http: 3,
  verbose: 4,
  debug: 5,
  silly: 6,
};

const LEVEL_COLORS = {
  error: 'red',
  warn: 'yellow',
  info: 'green',
  http: 'magenta',
  verbose: 'cyan',
  debug: 'blue',
  silly: 'magenta',
};

function formatTimestamp(date = new Date()) {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${h}:${m}:${s}.${ms}`;
}

// Custom format for tree visualization
function formatLine({ level, message, timestamp, category, depth, ...metadata }) {
  const indent = '  '.repeat(depth || 0);
  const categoryLabel = category ? `[${category}]` : '';
  const color = LEVEL_COLORS[level];
  const coloredLevel = color ? styleText(color, level, { validateStream: false }) : level;

  let msg = `${timestamp} ${coloredLevel} ${categoryLabel} ${indent}${message}`;

  if (Object.keys(metadata).length > 0) {
    msg += `\n${indent}  ${JSON.stringify(metadata, null, 2)}`;
  }

  return msg;
}

export function createLogger({
  level = process.env.FNET_LOG_LEVEL || 'info',
  write = (line) => process.stdout.write(`${line}\n`),
  now = () => new Date(),
} = {}) {
  const instance = {
    level,
    log(lvl, message, meta = {}) {
      const target = LEVELS[lvl];
      const threshold = LEVELS[instance.level];
      if (target === undefined || threshold === undefined || target > threshold) {
        return;
      }
      const line = formatLine({
        ...(meta && typeof meta === 'object' ? meta : {}),
        level: lvl,
        message,
        timestamp: formatTimestamp(now()),
      });
      write(line);
    },
  };

  for (const lvl of Object.keys(LEVELS)) {
    instance[lvl] = (message, meta = {}) => instance.log(lvl, message, meta);
  }

  return instance;
}

// Create logger instance
const logger = createLogger();

// Category-based logging
export const createCategoryLogger = (category) => {
  return {
    debug: (message, meta = {}) => logger.debug(message, { category, ...meta }),
    info: (message, meta = {}) => logger.info(message, { category, ...meta }),
    warn: (message, meta = {}) => logger.warn(message, { category, ...meta }),
    error: (message, meta = {}) => logger.error(message, { category, ...meta }),
  };
};

// Tree-specific logger
export const treeLogger = createCategoryLogger('tree');

// BPMN-specific logger
export const bpmnLogger = createCategoryLogger('bpmn');

// Enable/disable categories via environment variable
// Example: FNET_LOG_CATEGORIES=tree,bpmn
const enabledCategories = process.env.FNET_LOG_CATEGORIES?.split(',') || [];

export const isLogEnabled = (category) => {
  if (enabledCategories.length === 0) return false;
  return enabledCategories.includes(category);
};

export default logger;
