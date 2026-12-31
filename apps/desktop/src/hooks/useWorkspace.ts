import { useCallback, useEffect, useState } from 'react'
import type { WorkspaceEntry } from '../components/explorer/ExplorerPanel'
import type { EditorTab } from '../components/editor/EditorPanel'

export default function useWorkspace() {
  const [workspacePath, setWorkspacePath] = useState<string | null>(null)
  const [workspaceEntries, setWorkspaceEntries] = useState<WorkspaceEntry[]>([])
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    new Set(['']),
  )
  const [directoryEntries, setDirectoryEntries] = useState<
    Record<string, WorkspaceEntry[]>
  >({})
  const [loadingDirectories, setLoadingDirectories] = useState<Set<string>>(
    new Set(),
  )
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null)
  const [openTabs, setOpenTabs] = useState<EditorTab[]>([])

  const activeTab =
    openTabs.find((tab) => tab.path === activeFilePath) ?? null

  const fileContent = activeTab?.content ?? null
  const isDirty =
    activeTab !== null && activeTab.content !== activeTab.savedContent
  const fileLoading = activeTab?.isLoading ?? false
  const fileError = activeTab?.error ?? null
  const isSaving = activeTab?.isSaving ?? false
  const saveStatus = activeTab?.saveStatus ?? ''

  const handleOpenProject = useCallback(async (): Promise<string | null> => {
    const hasUnsavedChanges = openTabs.some(
      (tab) => tab.content !== tab.savedContent,
    )

    if (
      hasUnsavedChanges &&
      !window.confirm(
        'You have unsaved changes. Discard them and open another workspace?',
      )
    ) {
      return null
    }

    try {
      const selectedPath =
        await window.electronAPI.workspace.openDirectory()

      if (!selectedPath) return null

      setWorkspacePath(selectedPath)
      setWorkspaceEntries([])
      setWorkspaceError(null)
      setActiveFilePath(null)
      setOpenTabs([])
      setExpandedPaths(new Set(['']))
      setDirectoryEntries({})
      setLoadingDirectories(new Set())

      const entries =
        await window.electronAPI.workspace.readDirectory('')

      setWorkspaceEntries(entries)
      setDirectoryEntries({ '': entries })
      return selectedPath
    } catch (error) {
      console.error('Failed to open workspace:', error)
      setWorkspaceError(
        error instanceof Error
          ? error.message
          : 'Unable to open this workspace.',
      )
      return null
    }
  }, [openTabs])

  const handleOpenFile = useCallback(
    async (entry: WorkspaceEntry) => {
      if (entry.type !== 'file') return

      const existingTab = openTabs.find(
        (tab) => tab.path === entry.path,
      )

      if (existingTab) {
        setActiveFilePath(entry.path)
        return
      }

      const newTab: EditorTab = {
        path: entry.path,
        content: '',
        savedContent: '',
        isLoading: true,
        isSaving: false,
        saveStatus: '',
        error: null,
      }

      setOpenTabs((current) => [...current, newTab])
      setActiveFilePath(entry.path)

      try {
        const result = await window.electronAPI.workspace.readFile(
          entry.path,
        )

        setOpenTabs((current) =>
          current.map((tab) =>
            tab.path === entry.path
              ? {
                  ...tab,
                  content: result.content,
                  savedContent: result.content,
                  isLoading: false,
                }
              : tab,
          ),
        )
      } catch (error) {
        console.error('Failed to open file:', error)

        setOpenTabs((current) =>
          current.map((tab) =>
            tab.path === entry.path
              ? {
                  ...tab,
                  isLoading: false,
                  error:
                    error instanceof Error
                      ? error.message
                      : 'Unable to open this file.',
                }
              : tab,
          ),
        )
      }
    },
    [openTabs],
  )

  const handleSaveFile = useCallback(async (requestedPath?: string) => {
    const tabToSave = requestedPath
      ? openTabs.find((tab) => tab.path === requestedPath)
      : activeTab
    if (!tabToSave || tabToSave.content === tabToSave.savedContent || tabToSave.isSaving) return

    const pathToSave = tabToSave.path
    const contentToSave = tabToSave.content

    setOpenTabs((current) =>
      current.map((tab) =>
        tab.path === pathToSave
          ? {
              ...tab,
              isSaving: true,
              saveStatus: 'Saving…',
              error: null,
            }
          : tab,
      ),
    )

    try {
      await window.electronAPI.workspace.saveFile(
        pathToSave,
        contentToSave,
      )

      setOpenTabs((current) =>
        current.map((tab) =>
          tab.path === pathToSave
            ? {
                ...tab,
                savedContent: contentToSave,
                isSaving: false,
                saveStatus: 'Saved',
              }
            : tab,
        ),
      )
    } catch (error) {
      console.error('Failed to save file:', error)

      setOpenTabs((current) =>
        current.map((tab) =>
          tab.path === pathToSave
            ? {
                ...tab,
                isSaving: false,
                saveStatus: 'Save failed',
                error:
                  error instanceof Error
                    ? error.message
                    : 'Unable to save this file.',
              }
            : tab,
        ),
      )
    }
  }, [activeTab, openTabs])

  const handleCloseTab = useCallback(
    (path: string) => {
      const tabToClose = openTabs.find((tab) => tab.path === path)
      if (!tabToClose) return false

      if (
        tabToClose.content !== tabToClose.savedContent &&
        !window.confirm(
          `Discard unsaved changes to ${path.split(/[\\/]/).pop()}?`,
        )
      ) {
        return false
      }

      const tabIndex = openTabs.findIndex((tab) => tab.path === path)
      const remainingTabs = openTabs.filter(
        (tab) => tab.path !== path,
      )

      setOpenTabs(remainingTabs)

      if (activeFilePath === path) {
        const nextTab =
          remainingTabs[Math.max(0, tabIndex - 1)] ??
          remainingTabs[0] ??
          null

        setActiveFilePath(nextTab?.path ?? null)
      }
      return true
    },
    [openTabs, activeFilePath],
  )

  const toggleDirectory = useCallback(
    async (entry: WorkspaceEntry) => {
      const isExpanded = expandedPaths.has(entry.path)

      if (isExpanded) {
        setExpandedPaths((current) => {
          const next = new Set(current)
          next.delete(entry.path)
          return next
        })
        return
      }

      setExpandedPaths((current) => new Set(current).add(entry.path))

      if (!directoryEntries[entry.path]) {
        setLoadingDirectories((current) =>
          new Set(current).add(entry.path),
        )

        try {
          const entries =
            await window.electronAPI.workspace.readDirectory(
              entry.path,
            )

          setDirectoryEntries((current) => ({
            ...current,
            [entry.path]: entries,
          }))
        } catch (error) {
          console.error('Failed to read directory:', error)
          setWorkspaceError(
            error instanceof Error
              ? error.message
              : 'Unable to read directory.',
          )
        } finally {
          setLoadingDirectories((current) => {
            const next = new Set(current)
            next.delete(entry.path)
            return next
          })
        }
      }
    },
    [expandedPaths, directoryEntries],
  )

  // Refresh the Explorer after external workspace changes, such as a
  // successfully applied GPT handoff package. Cached expanded directories
  // are refreshed too, and clean editor tabs are reloaded from disk.
  const refreshWorkspace = useCallback(async () => {
    if (!workspacePath) return

    try {
      const rootEntries = await window.electronAPI.workspace.readDirectory('')
      const cachedDirectoryPaths = Object.keys(directoryEntries).filter(
        (relativePath) => relativePath.length > 0,
      )

      const refreshedDirectories: Record<string, WorkspaceEntry[]> = {
        '': rootEntries,
      }

      const directoryResults = await Promise.all(
        cachedDirectoryPaths.map(async (relativePath) => {
          try {
            const entries = await window.electronAPI.workspace.readDirectory(
              relativePath,
            )
            return { path: relativePath, entries }
          } catch (error) {
            // A cached directory may have been removed or renamed since it
            // was last expanded. Drop it from the refreshed cache.
            console.warn(`Unable to refresh directory ${relativePath}:`, error)
            return null
          }
        }),
      )

      for (const result of directoryResults) {
        if (result) {
          refreshedDirectories[result.path] = result.entries
        }
      }

      setWorkspaceEntries(rootEntries)
      setDirectoryEntries(refreshedDirectories)

      // Reload clean tabs so files changed by an approved handoff are not
      // left showing stale contents. Never replace a tab with unsaved edits.
      const tabResults = await Promise.all(
        openTabs.map(async (tab) => {
          if (tab.content !== tab.savedContent || tab.isSaving) return null

          try {
            const result = await window.electronAPI.workspace.readFile(tab.path)
            return { path: tab.path, content: result.content }
          } catch (error) {
            console.warn(`Unable to refresh open file ${tab.path}:`, error)
            return null
          }
        }),
      )

      const refreshedTabContents = new Map<string, string>()
      for (const result of tabResults) {
        if (result) {
          refreshedTabContents.set(result.path, result.content)
        }
      }

      if (refreshedTabContents.size > 0) {
        setOpenTabs((current) =>
          current.map((tab) => {
            const refreshedContent = refreshedTabContents.get(tab.path)

            if (
              refreshedContent === undefined ||
              tab.content !== tab.savedContent ||
              tab.isSaving
            ) {
              return tab
            }

            return {
              ...tab,
              content: refreshedContent,
              savedContent: refreshedContent,
              isLoading: false,
              error: null,
              saveStatus: 'Reloaded',
            }
          }),
        )
      }

      setWorkspaceError(null)
    } catch (error) {
      console.error('Failed to refresh workspace:', error)
      setWorkspaceError(
        error instanceof Error
          ? error.message
          : 'Unable to refresh the workspace.',
      )
    }
  }, [workspacePath, directoryEntries, openTabs])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === 's'
      ) {
        event.preventDefault()
        void handleSaveFile()
      }
    }

    window.addEventListener('keydown', handleKeyDown)

    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [handleSaveFile])

  return {
    workspacePath,
    workspaceEntries,
    expandedPaths,
    directoryEntries,
    loadingDirectories,
    workspaceError,
    activeFilePath,
    openTabs,
    activeTab,
    fileContent,
    isDirty,
    fileLoading,
    fileError,
    isSaving,
    saveStatus,
    setActiveFilePath,
    setOpenTabs,
    handleOpenProject,
    handleOpenFile,
    handleSaveFile,
    handleCloseTab,
    toggleDirectory,
    refreshWorkspace,
  }
}
