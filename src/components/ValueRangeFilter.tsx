/** A "Retail $ min – max" pair, typed in dollars. Shared by Registry search's
 *  results bar and the Wishlist filter card; the strings are parsed by
 *  `parseDollars` in `lib/registryResults.ts`, so a blank or unparseable
 *  bound means "no bound" rather than "hide everything".
 *
 *  Inherits its text size and colour from the row it sits in. */
export function ValueRangeFilter({
  label,
  min,
  max,
  onMin,
  onMax,
}: {
  label: string;
  min: string;
  max: string;
  onMin: (v: string) => void;
  onMax: (v: string) => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span>{label} $</span>
      <input
        type="text"
        inputMode="decimal"
        className="input !w-16 !py-0.5 !text-[11px]"
        value={min}
        onChange={(e) => onMin(e.target.value)}
        placeholder="min"
        title={`Minimum ${label.toLowerCase()} value`}
      />
      <span>–</span>
      <input
        type="text"
        inputMode="decimal"
        className="input !w-16 !py-0.5 !text-[11px]"
        value={max}
        onChange={(e) => onMax(e.target.value)}
        placeholder="max"
        title={`Maximum ${label.toLowerCase()} value`}
      />
    </div>
  );
}
