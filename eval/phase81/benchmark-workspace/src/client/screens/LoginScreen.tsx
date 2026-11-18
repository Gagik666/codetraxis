import React, { useState } from "react";
import { ErrorBanner } from "../../shared/ErrorBanner";
import { useAuth } from "../hooks/useAuth";

export function LoginScreen() {
  const { signIn, isAuthenticated } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<Error | null>(null);

  const handleSubmit = async (evt: React.FormEvent) => {
    evt.preventDefault();
    setError(null);
    try {
      await signIn(email, password);
    } catch (err) {
      setError(err instanceof Error ? err : new Error("Authentication failed"));
    }
  };

  return React.createElement(
    "form",
    { onSubmit: handleSubmit },
    React.createElement(ErrorBanner, { error, onDismiss: () => setError(null) }),
    isAuthenticated ? React.createElement("p", null, "Signed in") : null
  );
}
