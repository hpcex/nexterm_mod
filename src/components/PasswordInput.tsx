import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff } from "lucide-react";

/**
 * Password field with a show / hide toggle (session editor). Hidden again whenever the
 * field is remounted, e.g. when the dialog is reopened.
 */
export const PasswordInput: React.FC<
  Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> & {
    value: string;
    onChange: (value: string) => void;
  }
> = ({ value, onChange, className = "text-input", ...rest }) => {
  const { t } = useTranslation();
  const [shown, setShown] = useState(false);
  return (
    <div className="input-with-btn">
      <input
        {...rest}
        type={shown ? "text" : "password"}
        className={className}
        autoComplete="new-password"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        className="btn-secondary"
        onClick={() => setShown((s) => !s)}
        title={t(shown ? "onekey.hide" : "onekey.show")}
        aria-label={t(shown ? "onekey.hide" : "onekey.show")}
        aria-pressed={shown}
      >
        {shown ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
};
