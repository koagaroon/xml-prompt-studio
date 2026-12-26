import { useEffect, useRef, useState, type RefObject } from "react";
import { isTauriEnvironment, openLicense, type LicenseTarget } from "./tauri";
import { containModalTab } from "./modal-focus";
import type { ModalState } from "./types";

type ModalDialogProps = {
  modal: ModalState;
  ribbonRef: RefObject<HTMLElement | null>;
  bodyRef: RefObject<HTMLElement | null>;
  fallbackFocusId: string;
  onClose: () => void;
  onConfirm: () => void;
};

function canRestoreFocusTo(element: HTMLElement | null): element is HTMLElement {
  if (!element || !element.isConnected) {
    return false;
  }
  if (element === document.body || element === document.documentElement) {
    return false;
  }
  return element.tabIndex >= 0 && !element.matches(":disabled");
}

function LicenseLinks() {
  const desktop = isTauriEnvironment();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open(target: LicenseTarget) {
    if (opening) return;
    setOpening(true);
    setError(null);
    try {
      await openLicense(target);
    } catch {
      setError(
        target === "github"
          ? "Couldn’t open the browser. Try again or use the offline copy."
          : "Couldn’t save or open the text file. Try again or view the notices on GitHub."
      );
    } finally {
      setOpening(false);
    }
  }

  const links = [
    {
      target: "github",
      label: "View on GitHub",
      description: desktop
        ? "Open the license overview in your browser."
        : "Read the license overview in a new tab.",
      href: "https://github.com/koagaroon/xml-prompt-studio/blob/master/THIRD-PARTY-NOTICES.md",
    },
    {
      target: "offline",
      label: "Open offline copy",
      description: desktop
        ? "Save the full notices in the app cache and open the .txt file in your default text editor."
        : "Read the full bundled text in a new tab.",
      href: "./third-party-notices.txt",
    },
  ] as const;

  return (
    <div className="license-links">
      {links.map(({ target, label, description, href }) => (
        <div key={target}>
          {desktop ? (
            <button
              type="button"
              role="link"
              className="license-link"
              aria-describedby={target + "-description"}
              aria-disabled={opening}
              onClick={() => void open(target)}
            >
              {label}
            </button>
          ) : (
            <a
              className="license-link"
              aria-describedby={target + "-description"}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {label}
            </a>
          )}
          <p id={target + "-description"}>{description}</p>
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

// Shared modal surface for destructive confirmations and license links.
// Marks the background shell inert, wraps Tab inside active controls, handles
// Escape and full left-button press+release outside clicks, resets safe initial
// focus across modal replacements, and restores focus on close.
export function ModalDialog({
  modal,
  ribbonRef,
  bodyRef,
  fallbackFocusId,
  onClose,
  onConfirm,
}: ModalDialogProps) {
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const overlayPressedRef = useRef(false);
  const overlayReleasedRef = useRef(false);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const isOpen = modal !== null;
  const modalId = modal?.id ?? null;
  const noticesOpen = modal?.kind === "notices";
  const confirmRequest = modal?.kind === "confirm" ? modal.request : null;

  // Run the open/close lifecycle effect FIRST so `previouslyFocused` is captured
  // before the `[modalId]` effect below moves focus onto Cancel/Close.
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const ribbon = ribbonRef.current;
    const body = bodyRef.current;
    if (ribbon) ribbon.inert = true;
    if (body) body.inert = true;
    const handleKey = (event: KeyboardEvent) => {
      if (dialogRef.current) {
        containModalTab(event, dialogRef.current);
      }
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("keydown", handleKey);
      overlayPressedRef.current = false;
      overlayReleasedRef.current = false;
      if (ribbon) ribbon.inert = false;
      if (body) body.inert = false;
      if (canRestoreFocusTo(previouslyFocused)) {
        previouslyFocused.focus();
      } else {
        document.getElementById(fallbackFocusId)?.focus();
      }
    };
  }, [isOpen, ribbonRef, bodyRef, fallbackFocusId]);

  useEffect(() => {
    overlayPressedRef.current = false;
    overlayReleasedRef.current = false;
    if (modalId !== null) {
      cancelButtonRef.current?.focus();
    }
  }, [modalId]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const active = document.activeElement;
    if (!dialogRef.current?.contains(active)) {
      cancelButtonRef.current?.focus();
    }
  });

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        overlayPressedRef.current = event.button === 0 && event.target === event.currentTarget;
        overlayReleasedRef.current = false;
      }}
      onMouseUp={(event) => {
        overlayReleasedRef.current = event.button === 0 && event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const shouldClose =
          event.target === event.currentTarget &&
          overlayPressedRef.current &&
          overlayReleasedRef.current;
        overlayPressedRef.current = false;
        overlayReleasedRef.current = false;
        if (shouldClose) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby={noticesOpen ? undefined : "confirm-desc"}
        tabIndex={-1}
      >
        <h3 id="confirm-title">{noticesOpen ? "Third-party licenses" : confirmRequest?.title}</h3>
        {noticesOpen ? <LicenseLinks /> : <p id="confirm-desc">{confirmRequest?.description}</p>}
        <div className="dialog-buttons">
          <button type="button" ref={cancelButtonRef} onClick={onClose}>
            {noticesOpen ? "Close" : "Cancel"}
          </button>
          {confirmRequest && (
            <button
              type="button"
              className={confirmRequest.confirmKind === "danger" ? "danger-button" : undefined}
              onClick={onConfirm}
            >
              {confirmRequest.confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
