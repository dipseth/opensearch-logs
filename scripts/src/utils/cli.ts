/**
 * Simple CLI argument parser. No external dependencies.
 *
 * Supports: --flag value, --flag=value, --boolean-flag, -s shorthand
 */

interface ArgDef {
  short?: string;
  type: "string" | "number" | "boolean";
  default?: string | number | boolean;
  choices?: string[];
  required?: boolean;
}

export function parseArgs<T>(
  defs: Record<string, ArgDef>,
  argv: string[] = process.argv.slice(2),
): T {
  const result: Record<string, unknown> = {};

  // Set defaults
  for (const [key, def] of Object.entries(defs)) {
    if (def.default !== undefined) result[key] = def.default;
    else if (def.type === "boolean") result[key] = false;
  }

  // Build short-to-long lookup
  const shortMap = new Map<string, string>();
  for (const [key, def] of Object.entries(defs)) {
    if (def.short) shortMap.set(def.short, key);
  }

  let i = 0;
  while (i < argv.length) {
    let arg = argv[i];
    let value: string | undefined;

    // Handle --flag=value
    const eqIndex = arg.indexOf("=");
    if (eqIndex !== -1) {
      value = arg.slice(eqIndex + 1);
      arg = arg.slice(0, eqIndex);
    }

    // Resolve short flags
    let key: string | undefined;
    if (arg.startsWith("--")) {
      const longKey = arg.slice(2);
      // Convert kebab-case to camelCase for lookup
      const camelKey = longKey.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      key = camelKey in defs ? camelKey : longKey in defs ? longKey : undefined;
      // Also try the raw kebab form mapped to a defined key
      if (!key) {
        for (const [defKey] of Object.entries(defs)) {
          const kebab = defKey.replace(/([A-Z])/g, "-$1").toLowerCase();
          if (kebab === longKey) { key = defKey; break; }
        }
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      key = shortMap.get(arg.slice(1));
    }

    if (!key || !(key in defs)) {
      i++;
      continue;
    }

    const def = defs[key];
    if (def.type === "boolean") {
      result[key] = true;
      i++;
    } else {
      const val = value ?? argv[++i];
      if (val === undefined) {
        console.error(`ERROR: --${key} requires a value`);
        process.exit(1);
      }
      if (def.type === "number") {
        result[key] = Number(val);
      } else {
        if (def.choices && !def.choices.includes(val)) {
          console.error(`ERROR: --${key} must be one of: ${def.choices.join(", ")}`);
          process.exit(1);
        }
        result[key] = val;
      }
      i++;
    }
  }

  // Check required
  for (const [key, def] of Object.entries(defs)) {
    if (def.required && result[key] === undefined) {
      const kebab = key.replace(/([A-Z])/g, "-$1").toLowerCase();
      console.error(`ERROR: --${kebab} is required`);
      process.exit(1);
    }
  }

  return result as T;
}
