export type NetTab = "response" | "responseHeaders" | "request" | "requestHeaders";
export type ResponseView = "code" | "preview";

export interface NetworkItemUIState {
  activeTab?: NetTab;
  responseView?: ResponseView;
  expandedJsonPathsBySection?: Readonly<Record<string, readonly string[]>>;
}

export interface TimelineExpansionController {
  expandedIds: ReadonlySet<string>;
  uiStateById: ReadonlyMap<string, NetworkItemUIState>;
  toggleExpanded: (id: string) => void;
  setItemTab: (id: string, tab: NetTab) => void;
  setItemResponseView: (id: string, view: ResponseView) => void;
  toggleJsonPath: (id: string, section: string, path: string, expanded: boolean) => void;
  removeEventState: (id: string) => void;
  clearAll: () => void;
}
