const SKELETON_CARDS = ["card-a", "card-b", "card-c", "card-d"];
const SKELETON_ROWS = ["row-a", "row-b", "row-c", "row-d"];
const SKELETON_SECTIONS = ["primary", "secondary"];

export default function EmployeeRouteLoading() {
  return (
    <div
      className="space-y-6"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">Loading workspace content...</span>

      <div aria-hidden="true" className="space-y-6">
        <div className="border-b border-border pb-5">
          <div className="h-3 w-28 animate-pulse rounded-full bg-muted" />
          <div className="mt-2.5 h-7 w-64 max-w-full animate-pulse rounded-lg bg-muted" />
          <div className="mt-2.5 h-3.5 w-full max-w-2xl animate-pulse rounded-full bg-muted" />
        </div>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {SKELETON_CARDS.map((key) => (
            <div
              key={key}
              className="rounded-2xl border border-border bg-surface px-4 py-4 shadow-xs"
            >
              <div className="h-3 w-24 animate-pulse rounded-full bg-muted" />
              <div className="mt-4 h-7 w-14 animate-pulse rounded-lg bg-muted" />
            </div>
          ))}
        </div>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          {SKELETON_SECTIONS.map((key) => (
            <section
              key={key}
              className="overflow-hidden rounded-2xl border border-border bg-surface shadow-xs"
            >
              <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-4 sm:px-5">
                <div className="min-w-0 space-y-2">
                  <div className="h-4 w-36 animate-pulse rounded-full bg-muted" />
                  <div className="h-3 w-52 max-w-full animate-pulse rounded-full bg-muted" />
                </div>
                <div className="h-8 w-20 shrink-0 animate-pulse rounded-lg bg-muted" />
              </div>
              <div className="space-y-3 p-4 sm:p-5">
                {SKELETON_ROWS.map((row) => (
                  <div key={row} className="flex items-center gap-3">
                    <div className="h-9 w-9 shrink-0 animate-pulse rounded-full bg-muted" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="h-3.5 w-2/3 animate-pulse rounded-full bg-muted" />
                      <div className="h-3 w-1/3 animate-pulse rounded-full bg-muted" />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
