import React from "react";
import { AuthProvider } from "./context/AuthContext";
import { useAuth } from "./hooks/useAuth";
import { LoginScreen } from "./screens/LoginScreen";
import { OrdersScreen } from "./screens/OrdersScreen";

function AppShell() {
  const { isAuthenticated } = useAuth();
  return isAuthenticated
    ? React.createElement(OrdersScreen)
    : React.createElement(LoginScreen);
}

export function App() {
  return React.createElement(AuthProvider, null, React.createElement(AppShell));
}
