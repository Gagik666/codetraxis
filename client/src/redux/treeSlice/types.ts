import type { ITreeModel } from "../../axios/tree/treeModel";

export interface IInitialState {
  appTree: ITreeModel | null;
  projectId: string | null;
  revision: number;
}