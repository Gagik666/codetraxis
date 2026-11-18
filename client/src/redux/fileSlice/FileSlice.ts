import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { IFileState, SourceNavigationTarget } from './types';
import type { RootState } from '../Store';
import { getFileContentThunk } from './asyncthunk';

const initialState: IFileState = {
    selectedFile: null,
    loading: false,
    navigationTarget: null,
};

const FileSlice = createSlice({
    name: 'fileSlice',
    initialState,
    reducers: {
        clearFile: (state) => {
            state.selectedFile = null;
            state.navigationTarget = null;
        },
        setNavigationTarget: (state, action: PayloadAction<SourceNavigationTarget | null>) => {
            state.navigationTarget = action.payload;
        },
    },
    extraReducers: (builder) => {
        builder
            .addCase(getFileContentThunk.pending, (state) => {
                state.loading = true;
            })
            .addCase(getFileContentThunk.fulfilled, (state, action) => {
                state.selectedFile = action.payload;
                state.loading = false;
            })
            .addCase(getFileContentThunk.rejected, (state) => {
                state.loading = false;
            });
    },
});

export const { clearFile, setNavigationTarget } = FileSlice.actions;

export const selectFile = (state: RootState) => state.fileReducer.selectedFile;
export const selectFileLoading = (state: RootState) => state.fileReducer.loading;
export const selectNavigationTarget = (state: RootState) => state.fileReducer.navigationTarget;

export default FileSlice.reducer;
