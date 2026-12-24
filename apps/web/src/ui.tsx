import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type InputHTMLAttributes,
  type TextareaHTMLAttributes,
  type SelectHTMLAttributes,
} from "react";
import { Button } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { useLanguage } from "./language";
import { LocalizedError, translate } from "./i18n";
import { RequestError } from "./api";

export { Button };
export const message = (error: unknown) =>
  error instanceof Error ? error.message : translate("en", "ui.failed");
export function ErrorNotice({ error }: { error?: unknown }) {
  const { t } = useLanguage();
  return error ? (
    <p className="notice error" role="alert">
      {error instanceof LocalizedError || (error instanceof RequestError && error.translationKey) ? t(error.translationKey!, error.translationValues) : error instanceof Error ? error.message : t("ui.failed")}
    </p>
  ) : null;
}
export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
export const Input = (props: InputHTMLAttributes<HTMLInputElement>) => (
  <input {...props} className={`input ${props.className ?? ""}`} />
);
export const Textarea = (
  props: TextareaHTMLAttributes<HTMLTextAreaElement>,
) => <textarea {...props} className={`input ${props.className ?? ""}`} />;
export const Select = (props: SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...props} className={`input ${props.className ?? ""}`} />
);
export function JsonField({
  label,
  value,
  onChange,
  hint,
  rows = 6,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  hint?: string;
  rows?: number;
}) {
  return (
    <Field label={label} hint={hint}>
      <Textarea
        spellCheck={false}
        className="code"
        rows={rows}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}
export function Check({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange(value: boolean): void;
  disabled?: boolean;
}) {
  return (
    <label className="check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  );
}
export function useAction() {
  const active = useRef(false),
    mounted = useRef(true);
  const [pending, setPending] = useState(false),
    [error, setError] = useState<unknown>();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = async (action: () => Promise<unknown>) => {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setError(undefined);
    try {
      await action();
    } catch (error) {
      if (mounted.current) setError(error);
    } finally {
      active.current = false;
      if (mounted.current) setPending(false);
    }
  };
  return { pending, error, run, clear: () => setError(undefined) };
}
export function Form({
  children,
  submit,
  label,
  className = "",
  submitDisabled = false,
}: {
  children: ReactNode;
  submit(): Promise<unknown>;
  label?: ReactNode;
  className?: string;
  submitDisabled?: boolean;
}) {
  const { t } = useLanguage();
  const action = useAction();
  return (
    <form
      className={`form ${className}`}
      aria-busy={action.pending}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (!submitDisabled) void action.run(submit);
      }}
    >
      <fieldset disabled={action.pending}>
        {children}
        <ErrorNotice error={action.error} />
        <Button
          type="submit"
          className="button primary"
          disabled={submitDisabled || action.pending}
        >
          {action.pending ? t("ui.processing") : label ?? t("ui.save")}
        </Button>
      </fieldset>
    </form>
  );
}
export function Action({
  children,
  onClick,
  disabled,
  dangerous = false,
}: {
  children: ReactNode;
  onClick(): Promise<unknown>;
  disabled?: boolean;
  dangerous?: boolean;
}) {
  const { t } = useLanguage();
  const action = useAction();
  return (
    <span className="inline-action">
      <Button
        type="button"
        className={`button ${dangerous ? "danger" : ""}`}
        disabled={disabled || action.pending}
        onClick={() => void action.run(onClick)}
      >
        {action.pending ? t("ui.processing") : children}
      </Button>
      <ErrorNotice error={action.error} />
    </span>
  );
}
export function Confirm({
  title,
  description,
  children,
  onConfirm,
}: {
  title: string;
  description: string;
  children: ReactNode;
  onConfirm(): Promise<unknown>;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false),
    action = useAction();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!action.pending) {
          setOpen(value);
          action.clear();
        }
      }}
    >
      <Dialog.Trigger className="button danger">{children}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="dialog-backdrop" />
        <Dialog.Popup className="dialog-popup">
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Description>{description}</Dialog.Description>
          <ErrorNotice error={action.error} />
          <div className="actions">
            <Dialog.Close className="button" disabled={action.pending}>
              {t("ui.back")}
            </Dialog.Close>
            <Button
              className="button danger"
              disabled={action.pending}
              onClick={() =>
                void action.run(async () => {
                  await onConfirm();
                  setOpen(false);
                })
              }
            >
              {action.pending ? t("ui.processing") : t("ui.confirm")}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function useRemote<T>(
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
  retainOnRefresh = false,
) {
  const loader = useRef(load);
  loader.current = load;
  const [version, setVersion] = useState(0),
    [state, setState] = useState<{ key: string; data?: T; error?: unknown }>({
      key: "",
    });
  useEffect(() => {
    const controller = new AbortController();
    setState((prev) => retainOnRefresh && prev.key === key ? prev : { key });
    void loader
      .current(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ key, data });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setState({ key, error });
      });
    return () => controller.abort();
  }, [key, version, retainOnRefresh]);
  return {
    data: state.key === key ? state.data : undefined,
    error: state.key === key ? state.error : undefined,
    reload: () => setVersion((v) => v + 1),
  };
}
export function Loading({ error, retry }: { error?: unknown; retry(): void }) {
  const { t } = useLanguage();
  return error ? (
    <div className="empty">
      <ErrorNotice error={error} />
      <Button className="button" onClick={retry}>
        {t("ui.reload")}
      </Button>
    </div>
  ) : (
    <p className="empty" role="status">
      {t("ui.loading")}
    </p>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
export function PageTitle({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <header className="page-title">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      <div className="actions">{children}</div>
    </header>
  );
}
export function Pager({
  nextCursor,
  onNext,
  onReset,
}: {
  nextCursor?: string;
  onNext(value: string): void;
  onReset(): void;
}) {
  const { t } = useLanguage();
  return (
    <div className="actions pagination">
      <Button className="button" onClick={onReset}>
        {t("ui.latest")}
      </Button>
      <Button
        className="button"
        disabled={!nextCursor}
        onClick={() => nextCursor && onNext(nextCursor)}
      >
        {t("ui.next")}
      </Button>
    </div>
  );
}
