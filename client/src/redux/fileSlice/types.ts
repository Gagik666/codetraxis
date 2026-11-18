import type { IFileContent } from "../../axios/tree/treeService";

export interface SourceNavigationTarget {
    path: string;
    startLine: number;
    startColumn?: number;
    endLine?: number;
    endColumn?: number;
    requestId: number;
}

export interface IFileState {
    selectedFile: IFileContent | null;
    loading: boolean;
    navigationTarget: SourceNavigationTarget | null;
}
