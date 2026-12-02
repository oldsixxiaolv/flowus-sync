/** Non-cryptographic fingerprint so we can tell a local edit from our own write. */
export function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0");
  return hex(h1) + hex(h2);
}
