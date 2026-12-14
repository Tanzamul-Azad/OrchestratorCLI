export function OrchestratorLogo({ size = 32, className = "" }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
      <rect width="48" height="48" rx="12" fill="#09090b" />
      <g transform="translate(4 4) rotate(-27 20 20)" strokeWidth="3.5">
        <ellipse cx="26" cy="17" rx="11" ry="14.5" stroke="#9672ff" />
        <ellipse cx="20" cy="20" rx="11" ry="14.5" stroke="#bd9aff" />
        <ellipse cx="14" cy="23" rx="11" ry="14.5" stroke="#eee5ff" />
      </g>
    </svg>
  );
}
