import type { SVGProps } from "react";

interface IconProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

function StrokeIcon({
  size = 16,
  children,
  ...props
}: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function IconSidebar({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </StrokeIcon>
  );
}

export function IconSparkles({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M12 3l1.9 5.3L19 10.2l-5.1 1.9L12 17.4l-1.9-5.3L5 10.2l5.1-1.9L12 3z" />
      <path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z" />
    </StrokeIcon>
  );
}

export function IconGitBranch({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <circle cx="6" cy="5.5" r="2.2" />
      <circle cx="6" cy="18.5" r="2.2" />
      <circle cx="18" cy="7.5" r="2.2" />
      <path d="M6 7.7v8.6" />
      <path d="M6 13.5c0-3.5 12-1 12-3.8" />
    </StrokeIcon>
  );
}

export function IconPullRequest({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <circle cx="6" cy="6" r="2.2" />
      <circle cx="6" cy="18" r="2.2" />
      <circle cx="18" cy="18" r="2.2" />
      <path d="M6 8.2v7.6" />
      <path d="M13 6h2.5a2.5 2.5 0 0 1 2.5 2.5v7.3" />
      <path d="M15 4l-2.2 2 2.2 2" />
    </StrokeIcon>
  );
}

export function IconRemote({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.8 12h16.4" />
      <path d="M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5s1.2-6.1 3.6-8.5z" />
    </StrokeIcon>
  );
}

export function IconFetch({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 4v4.5h-4.5" />
    </StrokeIcon>
  );
}

export function IconUpload({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M12 16V4" />
      <path d="M7.5 8.5L12 4l4.5 4.5" />
      <path d="M5 19.5h14" />
    </StrokeIcon>
  );
}

export function IconDownload({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M12 4v12" />
      <path d="M7.5 11.5L12 16l4.5-4.5" />
      <path d="M5 19.5h14" />
    </StrokeIcon>
  );
}

export function IconCopy({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
    </StrokeIcon>
  );
}

export function IconCheck({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </StrokeIcon>
  );
}

export function IconClose({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M6 6l12 12M18 6L6 18" />
    </StrokeIcon>
  );
}

export function IconSettings({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z" />
    </StrokeIcon>
  );
}

export function IconPlus({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M12 5v14M5 12h14" />
    </StrokeIcon>
  );
}

export function IconAlert({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M10.3 4.3L2.8 17.5a1.8 1.8 0 0 0 1.55 2.7h15.3a1.8 1.8 0 0 0 1.55-2.7L13.7 4.3a1.95 1.95 0 0 0-3.4 0z" />
      <path d="M12 9.5v4.2" />
      <path d="M12 17h.01" />
    </StrokeIcon>
  );
}

export function IconChevronDown({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M6 9.5l6 6 6-6" />
    </StrokeIcon>
  );
}

export function IconShield({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M12 3.2l7 3v5.4c0 4.5-3 8.1-7 9.4-4-1.3-7-4.9-7-9.4V6.2l7-3z" />
      <path d="M9.2 12l2 2 3.8-4" />
    </StrokeIcon>
  );
}

export function IconSummary({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <path d="M5 7h14" />
      <path d="M5 12h10" />
      <path d="M5 17h7" />
    </StrokeIcon>
  );
}

export function IconTerminal({ size, ...props }: IconProps) {
  return (
    <StrokeIcon size={size} {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="M7.5 10l2.5 2.2-2.5 2.3" />
      <path d="M12.5 14.5h4" />
    </StrokeIcon>
  );
}

/*
 * Monochrome brand marks drawn from each project's published mark geometry.
 * Rendered with currentColor only (no brand colors).
 */
export function BrandGitHub({ size = 16, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 2C6.48 2 2 6.59 2 12.25c0 4.53 2.87 8.37 6.84 9.73.5.1.68-.22.68-.49 0-.24-.01-.88-.01-1.73-2.78.62-3.37-1.38-3.37-1.38-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.9 1.57 2.35 1.12 2.92.85.09-.67.35-1.12.64-1.38-2.22-.26-4.56-1.14-4.56-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.31.1-2.72 0 0 .84-.28 2.75 1.05A9.36 9.36 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.46.1 2.72.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.6.69.49A10.22 10.22 0 0 0 22 12.25C22 6.59 17.52 2 12 2z" />
    </svg>
  );
}

export function BrandGitLab({ size = 16, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M22.65 14.39L12 22.13 1.35 14.39a.84.84 0 0 1-.3-.94l1.22-3.78 2.44-7.51A.42.42 0 0 1 5.5 2.16l2.44 7.51h8.12l2.44-7.51a.42.42 0 0 1 .79 0l2.44 7.51 1.22 3.78a.84.84 0 0 1-.3.94z" />
    </svg>
  );
}

export function BrandBitbucket({ size = 16, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M3.1 4.5a.8.8 0 0 0-.8.92l2.45 14.87a1.1 1.1 0 0 0 1.07.91h12.6a.8.8 0 0 0 .8-.67l2.48-15.11a.8.8 0 0 0-.8-.92H3.1zm10.95 11H9.95l-1.1-5.75h6.3l-1.1 5.75z" />
    </svg>
  );
}
