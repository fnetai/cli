import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';
import { stepPath } from '../../common/report.js';

/**
 * HTTP Block Handler
 * Supports both shorthand (string URL) and full object syntax
 */

async function hits({ node }) {
  return node.definition.hasOwnProperty('http');
}

async function init({ node, initNode }) {
  node.type = 'http';

  // Initialize modules (enables m:: prefix for dynamic properties)
  await initModules({ node, initNode });

  // Support shorthand (string URL) and full object syntax
  const httpConfig = node.definition.http;

  let httpSettings;

  if (typeof httpConfig === 'string') {
    // Shorthand: http: "https://api.example.com/users"
    httpSettings = {
      url: httpConfig,
      method: 'GET',
      headers: {},
      timeout: 30000
    };
  } else if (typeof httpConfig === 'object') {
    for (const deadKey of ['responseType', 'followRedirects', 'validateStatus']) {
      if (Object.hasOwn(httpConfig, deadKey) && httpConfig[deadKey] !== undefined) {
        console.warn(`Warning: http.${deadKey} at ${stepPath(node)} is ignored (not supported).`);
      }
    }
    // Full object: http: { url: "...", method: "POST", ... }
    httpSettings = {
      url: httpConfig.url,
      method: httpConfig.method || 'GET',
      headers: httpConfig.headers || {},
      body: httpConfig.body,
      params: httpConfig.params,
      timeout: httpConfig.timeout || 30000
    };

    // Validate URL is provided
    if (!httpSettings.url) {
      throw new Error(`HTTP step ${stepPath(node)} requires a url property`);
    }
  } else {
    throw new Error(`HTTP step ${stepPath(node)} requires a string URL or object configuration`);
  }

  // Validate method
  const validMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
  const method = httpSettings.method.toUpperCase();
  if (!validMethods.includes(method)) {
    throw new Error(`HTTP step ${stepPath(node)} has invalid method '${httpSettings.method}'. Valid options: ${validMethods.join(', ')}`);
  }
  httpSettings.method = method;

  // Validate timeout
  if (httpSettings.timeout && (typeof httpSettings.timeout !== 'number' || httpSettings.timeout <= 0)) {
    throw new Error(`HTTP step ${stepPath(node)} timeout must be a positive number`);
  }

  // Store HTTP configuration back to definition (normalized)
  node.definition.http = httpSettings;

  // HTTP step doesn't have child nodes (it's a leaf step like 'call')
  // No need to extract child definition

  node.resolve = resolve;
}

async function resolve({ node, transformExpression, resolveNextBlock, resolveTypeCommon }) {
  node.context.transform = node.context.transform || structuredClone(node.definition);
  const transform = node.context.transform;


  if (transform.http.url) {
    transform.http.url = await transformExpression(transform.http.url);
  }

  if (transform.http.headers) {
    transform.http.headers = await transformExpression(transform.http.headers)
  }

  if (transform.http.body !== undefined) {
    transform.http.body = await transformExpression(transform.http.body);
  }

  if (transform.http.params) {
    transform.http.params = await transformExpression(transform.http.params);
  }

  if (transform.http.timeout) {
    transform.http.timeout = await transformExpression(transform.http.timeout);
  }

  await initCommonResolve({ node, transformExpression });

  // print, sleep and assert are expressions here too, as on every other step.
  await resolveTypeCommon({ node });

  resolveNextBlock({ node });
}

export default {
  hits,
  init
};

