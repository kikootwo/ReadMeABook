/**
 * Component: Audiobook release language settings
 * Documentation: documentation/phase3/release-language.md
 */

import { z } from 'zod';

export const RELEASE_LANGUAGE_KEY = 'indexer.release_language';

export const releaseLanguages = {
  en: 'English', da: 'Danish', nl: 'Dutch', fr: 'French', de: 'German',
  it: 'Italian', no: 'Norwegian', es: 'Spanish', sv: 'Swedish',
} as const;
export type ReleaseLanguage = keyof typeof releaseLanguages;

export const requestLanguageSchema = z.enum(Object.keys(releaseLanguages) as [ReleaseLanguage, ...ReleaseLanguage[]]);

export const releaseLanguageSchema = z.object({
  enabled: z.boolean(),
  preferred: z.union([z.literal('region'), requestLanguageSchema]),
  mode: z.enum(['conservative', 'strict']),
  allowUnknown: z.boolean(),
  showIndicators: z.boolean(),
  excludedTerms: z.string().max(1000),
}).strict();

export type ReleaseLanguageOptions = z.infer<typeof releaseLanguageSchema>;

export const defaultReleaseLanguage: ReleaseLanguageOptions = {
  enabled: false,
  preferred: 'region',
  mode: 'conservative',
  allowUnknown: true,
  showIndicators: true,
  excludedTerms: '',
};

/** Request preferences override only the target language. Admin enablement and exclusions always apply. */
export function requestLanguageOptions(value: string | null, override?: string | null) {
  const settings = parseReleaseLanguage(value);
  if (!settings.enabled || !override) return settings;
  const parsed = requestLanguageSchema.safeParse(override);
  return parsed.success ? { ...settings, preferred: parsed.data } : settings;
}

export function parseReleaseLanguage(value?: string | null): ReleaseLanguageOptions {
  if (!value) return defaultReleaseLanguage;
  try {
    const parsed = releaseLanguageSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : defaultReleaseLanguage;
  } catch {
    return defaultReleaseLanguage;
  }
}
