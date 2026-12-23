import { ComponentChildren, isValidElement } from 'preact';
import { cn } from '../../lib/utils.ts';
import { ModelChevronDownIcon } from '../icons/panel-icons.tsx';

export interface SettingsSectionProps {
  id?: string;
  title?: ComponentChildren;
  description?: ComponentChildren;
  actions?: ComponentChildren;
  children: ComponentChildren;
  class?: string;
}

export function SettingsSection({
  id,
  title,
  description,
  actions,
  children,
  class: className,
}: SettingsSectionProps) {
  return (
    <section id={id} class={cn('st-sec', className)}>
      {(title || description || actions) && (
        <div class="st-sec-head">
          <div class="min-w-0">
            {title && <h3 class="st-sec-title">{title}</h3>}
            {description && <p class="st-sec-desc">{description}</p>}
          </div>
          {actions && <div class="st-sec-actions">{actions}</div>}
        </div>
      )}
      <div class="st-sec-body">{children}</div>
    </section>
  );
}

export function SettingsDisclosure({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ComponentChildren;
}) {
  return (
    <details class="group/disclosure">
      <summary class="flex cursor-pointer list-none items-start gap-2 pb-9 [&::-webkit-details-marker]:hidden">
        <span
          aria-hidden="true"
          class="mt-0.5 text-fg-muted transition-transform -rotate-90 group-open/disclosure:rotate-0"
        >
          <ModelChevronDownIcon />
        </span>
        <span class="min-w-0">
          <span class="st-sec-title block">{title}</span>
          {description && <span class="st-sec-desc block">{description}</span>}
        </span>
      </summary>
      {children}
    </details>
  );
}

export function SettingsGroup({ children }: { children: ComponentChildren }) {
  return <div class="st-group">{children}</div>;
}

export function SettingsBlock({ children }: { children: ComponentChildren }) {
  return <div class="st-block">{children}</div>;
}

export function SettingsGroupCaption({ children }: { children: ComponentChildren }) {
  return <div class="st-group-cap">{children}</div>;
}

export function SettingsDangerGroup({ children }: { children: ComponentChildren }) {
  return <div class="st-group st-group-danger">{children}</div>;
}

export interface SettingsRowProps {
  label: string;
  description?: string;
  children: ComponentChildren;
  layout?: 'inline' | 'stacked';
}

export function SettingsRow({ label, description, children, layout = 'inline' }: SettingsRowProps) {
  const stackOnPhone =
    layout === 'inline' && !(isValidElement(children) && children.type === SettingsToggle);
  return (
    <div
      class={cn(
        'st-row',
        layout === 'stacked' && 'st-row-stacked',
        stackOnPhone && 'max-sm:block!'
      )}
    >
      <div class={cn('st-row-label', stackOnPhone && 'max-sm:mb-2')}>
        {label}
        {description && <div class="st-row-desc">{description}</div>}
      </div>
      <div class={cn('st-row-ctl', stackOnPhone && 'max-sm:w-full')}>{children}</div>
    </div>
  );
}

export interface SettingsSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  disabled?: boolean;
}

export function SettingsSelect({ value, onChange, options, disabled }: SettingsSelectProps) {
  return (
    <select
      value={value}
      onChange={(e) => onChange((e.target as HTMLSelectElement).value)}
      disabled={disabled}
      class="st-select"
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export interface SettingsToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  'data-testid'?: string;
  'aria-label'?: string;
}

export function SettingsToggle({
  checked,
  onChange,
  disabled,
  'data-testid': testId,
  'aria-label': label,
}: SettingsToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      class={cn('st-switch', checked && 'st-switch-on')}
      data-testid={testId}
    />
  );
}
