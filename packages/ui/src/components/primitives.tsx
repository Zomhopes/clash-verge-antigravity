import React from 'react';

export function Card({
  children,
  compact = false,
  className = '',
  style
}: {
  children: React.ReactNode;
  compact?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <div
      className={`ct-card ${compact ? 'ct-card-compact' : ''} ${className}`.trim()}
      style={style}
    >
      {children}
    </div>
  );
}

export function SectionHeader({
  title,
  subtitle,
  action
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="ct-row-between" style={{ marginBottom: 12 }}>
      <div>
        <h3 className="ct-section-title">{title}</h3>
        {subtitle ? <div className="ct-muted">{subtitle}</div> : null}
      </div>
      {action ? <div className="ct-row">{action}</div> : null}
    </div>
  );
}

export function Button({
  children,
  variant = 'default',
  size = 'md',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary' | 'danger' | 'ghost';
  size?: 'md' | 'sm';
}) {
  const variantClass =
    variant === 'primary'
      ? 'ct-btn-primary'
      : variant === 'danger'
        ? 'ct-btn-danger'
        : variant === 'ghost'
          ? 'ct-btn-ghost'
          : '';
  const sizeClass = size === 'sm' ? 'ct-btn-sm' : '';
  return (
    <button
      type="button"
      className={`ct-btn ${variantClass} ${sizeClass} ${className}`.trim()}
      {...props}
    >
      {children}
    </button>
  );
}

export function Badge({
  children,
  tone = 'neutral'
}: {
  children: React.ReactNode;
  tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
}) {
  const toneClass = tone === 'neutral' ? '' : `ct-badge-${tone}`;
  return <span className={`ct-badge ${toneClass}`.trim()}>{children}</span>;
}

export function Switch({
  checked,
  disabled = false,
  onChange,
  ariaLabel
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className="ct-switch"
      data-checked={checked ? 'true' : 'false'}
      onClick={() => onChange(!checked)}
    >
      <span className="ct-switch-thumb" />
    </button>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="ct-segmented" role="tablist">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={value === opt.value}
          data-active={value === opt.value ? 'true' : 'false'}
          className="ct-segmented-item"
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`ct-input ${props.className ?? ''}`.trim()} {...props} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={`ct-textarea ${props.className ?? ''}`.trim()} {...props} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={`ct-select ${props.className ?? ''}`.trim()} {...props} />;
}

export function NoticeBanner({
  tone = 'info',
  children,
  onDismiss
}: {
  tone?: 'info' | 'danger' | 'success';
  children: React.ReactNode;
  onDismiss?: () => void;
}) {
  return (
    <div className={`ct-notice ct-notice-${tone}`}>
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
      {onDismiss ? (
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          ×
        </Button>
      ) : null}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="ct-empty">
      <div style={{ fontWeight: 600, color: 'var(--ct-text)', marginBottom: 4 }}>{title}</div>
      {description ? <div style={{ marginBottom: action ? 12 : 0 }}>{description}</div> : null}
      {action}
    </div>
  );
}

export function Modal({
  open,
  title,
  onClose,
  footer,
  children
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="ct-modal-backdrop" onClick={onClose}>
      <div className="ct-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ct-modal-header">
          <h3 className="ct-section-title">{title}</h3>
          <Button variant="ghost" size="sm" onClick={onClose}>
            ×
          </Button>
        </div>
        <div className="ct-modal-body">{children}</div>
        {footer ? <div className="ct-modal-footer">{footer}</div> : null}
      </div>
    </div>
  );
}
