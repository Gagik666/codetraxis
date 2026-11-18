# Acme Storefront — CodeTraxis Phase 8.1 Benchmark App

Full-stack TypeScript + React + Express storefront sample used to benchmark AI coding assistants with and without CodeTraxis MCP.

## Architecture

- **Frontend (`src/client/`)**: React 19 SPA with `AuthContext`, custom hooks (`useAuth`, `useOrders`, `useCheckout`), screens (`LoginScreen`, `OrdersScreen`), and domain API services.
- **Shared (`src/shared/`)**: HTTP client (`apiClient.ts`) with automatic 401 token refresh retry and shared `ErrorBanner` component.
- **Backend (`src/server/`)**: Express 5 REST API with JWT authentication middleware (`requireAuth`), order repository, and payment gateway integration.
