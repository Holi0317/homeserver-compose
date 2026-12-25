const SECRET_PLACEHOLDER = /\{\{secret:([A-Za-z0-9._-]+)\}\}/g;

/** Render `{{secret:name}}` placeholders using caller-supplied bindings. */
export async function resolveSecretTemplate(
  content: string,
  references: Readonly<Record<string, string>>,
  resolve: (ref: string) => Promise<string>,
): Promise<string> {
  const names = [
    ...new Set(
      [...content.matchAll(SECRET_PLACEHOLDER)].map((match) => match[1]),
    ),
  ];
  if (names.length === 0) return content;
  const values = new Map<string, string>();
  for (const name of names) {
    if (!Object.hasOwn(references, name)) {
      throw new Error(`No reference declared for secret '${name}'`);
    }
    values.set(name, await resolve(references[name]));
  }
  return content.replaceAll(SECRET_PLACEHOLDER, (_match, name: string) => {
    const value = values.get(name);
    if (value === undefined) {
      throw new Error(`Secret '${name}' was not resolved`);
    }
    return value;
  });
}
