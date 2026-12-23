export function configuredPublicUrl(): URL | null {
  return URL.parse(process.env.HYPERNEO_PUBLIC_URL ?? process.env.PUBLIC_URL ?? '');
}
