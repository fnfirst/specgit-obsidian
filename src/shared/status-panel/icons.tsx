const base = { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
const lucide = { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.85, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

export const DotsIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <circle cx="3" cy="8" r="1.4" />
    <circle cx="8" cy="8" r="1.4" />
    <circle cx="13" cy="8" r="1.4" />
  </svg>
);

export const CheckIcon = () => (
  <svg {...base} strokeWidth={2}>
    <path d="M3 8.5l3.2 3L13 4.5" />
  </svg>
);

export const CloseIcon = () => (
  <svg {...base}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
);

export const ChevronIcon = () => (
  <svg {...base}>
    <path d="M6 3.5l4.5 4.5L6 12.5" />
  </svg>
);

export const ChevronRightIcon = ({ className }: { className?: string }) => (
  <svg {...base} width={14} height={14} className={className}>
    <path d="M6 3.5l4.5 4.5L6 12.5" />
  </svg>
);

export const FileDiffIcon = ({ className }: { className?: string }) => (
  <svg {...lucide} className={className}>
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
    <path d="M9 10h6" />
    <path d="M12 13V7" />
    <path d="M9 17h6" />
  </svg>
);

export const ClockFadingIcon = ({ className }: { className?: string }) => (
  <svg {...lucide} className={className}>
    <path d="M12 2a10 10 0 0 1 7.38 16.75" />
    <path d="M12 6v6l4 2" />
    <path d="M2.5 8.875a10 10 0 0 0-.5 3" />
    <path d="M2.83 16a10 10 0 0 0 2.43 3.4" />
    <path d="M4.636 5.235a10 10 0 0 1 .891-.857" />
    <path d="M8.644 21.42a10 10 0 0 0 7.631-.38" />
  </svg>
);

export const RobotIcon = () => (
  <svg {...base} width={12} height={12} viewBox="0 0 16 16" strokeWidth={1.6}>
    <path d="M8 2.5v2" />
    <rect x="3" y="4.5" width="10" height="8" rx="2" />
    <circle cx="6.2" cy="8.5" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="9.8" cy="8.5" r="0.9" fill="currentColor" stroke="none" />
  </svg>
);
