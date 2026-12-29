/**
 * Component: Indexer release language controls
 * Documentation: documentation/settings-pages.md
 */

import {
  defaultReleaseLanguage, releaseLanguages, type ReleaseLanguageOptions,
} from '@/lib/utils/release-language-settings';

type Props = {
  value?: ReleaseLanguageOptions;
  onChange: (value: ReleaseLanguageOptions) => void;
};

const fieldStyle = 'mt-1 block w-full rounded-md border border-gray-300 bg-white p-2 dark:border-gray-600 dark:bg-gray-900';
const checkboxStyle = 'h-5 w-5 shrink-0 rounded border-gray-300 text-blue-600 focus:ring-blue-500';

export function ReleaseLanguageSettings({ value = defaultReleaseLanguage, onChange }: Props) {
  const update = (patch: Partial<ReleaseLanguageOptions>) => onChange({ ...value, ...patch });

  return (
    <fieldset className="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100">
      <legend className="sr-only">Release language</legend>
      <label className="flex items-center gap-4 font-medium">
        <input type="checkbox" className={checkboxStyle} checked={value.enabled}
          onChange={e => update({ enabled: e.target.checked })} />
        Filter audiobook releases by language
      </label>
      <p className="ml-9 mt-1 text-gray-600 dark:text-gray-400">
        Use clues in release names to skip unwanted automatic downloads. You can still choose any release manually.
      </p>
      {value.enabled && (
        <div className="mt-4 space-y-4 sm:ml-9">
          <div className="grid gap-4 sm:grid-cols-2">
            <label>
              Preferred language
              <select className={fieldStyle} value={value.preferred}
                onChange={e => update({ preferred: e.target.value as ReleaseLanguageOptions['preferred'] })}>
                <option value="region">Use Audible region</option>
                {Object.entries(releaseLanguages).map(([code, name]) => (
                  <option key={code} value={code}>{name}</option>
                ))}
              </select>
            </label>
            <label>
              Filtering mode
              <select className={fieldStyle} value={value.mode}
                onChange={e => update({ mode: e.target.value as ReleaseLanguageOptions['mode'] })}>
                <option value="conservative">Conservative</option>
                <option value="strict">Strict</option>
              </select>
            </label>
          </div>
          <p className="text-gray-600 dark:text-gray-400">
            Conservative uses clear markers such as Deutsch. Strict also treats WEB-DK as likely Danish and can skip good releases.
          </p>
          <label className="flex items-center gap-3">
            <input type="checkbox" className={checkboxStyle} checked={value.allowUnknown}
              onChange={e => update({ allowUnknown: e.target.checked })} />
            Allow releases with unknown or conflicting languages as fallbacks
          </label>
          <p className="ml-8 text-gray-600 dark:text-gray-400">
            Preferred-language matches come first. With fallbacks enabled, the highest-ranked eligible unknown
            is next if no matching release is available.
          </p>
          <label className="flex items-center gap-3">
            <input type="checkbox" className={checkboxStyle} checked={value.showIndicators}
              onChange={e => update({ showIndicators: e.target.checked })} />
            Show language hints in interactive search
          </label>
          <label className="block">
            Additional excluded terms (optional)
            <textarea className={fieldStyle} rows={2} maxLength={1000} value={value.excludedTerms}
              placeholder="One word or phrase per line"
              onChange={e => update({ excludedTerms: e.target.value })} />
            <span className="text-xs text-gray-600 dark:text-gray-400">
              One phrase per line. Matches whole words outside the title and author, in any language.
            </span>
          </label>
        </div>
      )}
    </fieldset>
  );
}
