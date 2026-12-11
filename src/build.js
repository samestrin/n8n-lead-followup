// Fills "//@include <file>" markers in Code nodes with module source and turns
// Node built-in imports into bare-name requires allowed by n8n's module allowlist.

const INCLUDE = /^\/\/@include (\S+)$/gm;
const NODE_IMPORT = /^import \{([^}]+)\} from '(node:[^']+)';$/gm;

export function stripExports(source) {
  return source.replace(/^export /gm, '');
}

export function buildWorkflow(template, sources, business) {
  const fill = (code) =>
    code.replace(INCLUDE, (_, file) => {
      if (file === 'business') return `const BUSINESS = ${JSON.stringify(business)};`;
      if (!(file in sources)) throw new Error(`unknown include: ${file}`);
      return stripExports(sources[file]).replace(NODE_IMPORT, (_, names, module) =>
        `const {${names}} = require('${module.replace(/^node:/, '')}');`).trim();
    });

  return {
    ...template,
    nodes: template.nodes.map((n) =>
      n.type === 'n8n-nodes-base.code'
        ? { ...n, parameters: { ...n.parameters, jsCode: fill(n.parameters.jsCode) } }
        : n,
    ),
  };
}
