import { useState, useRef } from 'react';
import { useUploadPolicy } from '@/hooks/usePolicies';
import { Button } from '@/components/ui/button';

/**
 * Drag-and-drop upload zone for policy documents
 * Supports markdown files (.md) with presigned S3 URL flow
 * Shows progress, success, and error states with visual feedback
 */
export function PolicyUploadZone() {
  const [isDragging, setIsDragging] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<'idle' | 'uploading' | 'success' | 'error'>(
    'idle'
  );
  const [currentFile, setCurrentFile] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const uploadMutation = useUploadPolicy();

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);

    const files = [...e.dataTransfer.items]
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);

    // Filter for markdown files only
    const markdownFiles = files.filter(
      (file) => file.type === 'text/markdown' || file.name.endsWith('.md')
    );

    if (markdownFiles.length === 0) {
      setUploadStatus('error');
      setErrorMessage('Please upload markdown (.md) files only');
      setTimeout(() => {
        setUploadStatus('idle');
        setErrorMessage(null);
      }, 3000);
      return;
    }

    // Upload each file
    for (const file of markdownFiles) {
      await uploadFile(file);
    }
  };

  const handleBrowseClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const markdownFiles = Array.from(files).filter(
      (file) => file.type === 'text/markdown' || file.name.endsWith('.md')
    );

    if (markdownFiles.length === 0) {
      setUploadStatus('error');
      setErrorMessage('Please upload markdown (.md) files only');
      setTimeout(() => {
        setUploadStatus('idle');
        setErrorMessage(null);
      }, 3000);
      return;
    }

    for (const file of markdownFiles) {
      await uploadFile(file);
    }

    // Reset input
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const uploadFile = async (file: File) => {
    setUploadStatus('uploading');
    setCurrentFile(file.name);
    setErrorMessage(null);

    try {
      // Extract metadata from filename (basic parsing)
      // User can edit metadata later
      const nameWithoutExt = file.name.replace(/\.md$/i, '');
      const metadata = {
        name: nameWithoutExt,
        frameworkType: 'compliance', // Default, user can edit
        version: '1.0', // Default, user can edit
        tags: [],
      };

      await uploadMutation.mutateAsync({ file, metadata });

      // Show success state
      setUploadStatus('success');
      setTimeout(() => {
        setUploadStatus('idle');
        setCurrentFile(null);
      }, 2000);
    } catch (error) {
      setUploadStatus('error');

      // Extract detailed error message
      let errorMsg = 'Upload failed';
      if (error instanceof Error) {
        errorMsg = error.message;
      } else if (typeof error === 'object' && error !== null && 'message' in error) {
        errorMsg = String(error.message);
      }

      setErrorMessage(errorMsg);
      setTimeout(() => {
        setUploadStatus('idle');
        setCurrentFile(null);
        setErrorMessage(null);
      }, 5000);
    }
  };

  // Visual state classes
  const getContainerClasses = () => {
    const base = 'border-2 rounded-lg p-8 text-center transition-all duration-200';

    if (uploadStatus === 'success') {
      return `${base} bg-white/5 border-green-600 border-solid`;
    }

    if (uploadStatus === 'error') {
      return `${base} bg-white/5 border-red-500 border-dashed`;
    }

    if (isDragging) {
      return `${base} bg-white/10 border-[#f5b400] border-solid`;
    }

    return `${base} bg-white/5 border-white/10 border-dashed hover:bg-white/10 hover:border-white/15`;
  };

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={getContainerClasses()}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".md,text/markdown"
        multiple
        onChange={handleFileInputChange}
        className="hidden"
        aria-label="Upload policy documents"
      />

      {uploadStatus === 'idle' && (
        <div className="space-y-4">
          <div className="text-white/60">
            <p className="text-base font-medium mb-2">
              Drag and drop policy documents here (.md files)
            </p>
            <p className="text-sm text-white0">or</p>
          </div>
          <Button
            onClick={handleBrowseClick}
            variant="outline"
            className="bg-white/10 border-white/15 hover:bg-white/15 text-white"
          >
            Browse Files
          </Button>
        </div>
      )}

      {uploadStatus === 'uploading' && currentFile && (
        <div className="space-y-3">
          <div className="flex items-center justify-center gap-2">
            <svg
              className="animate-spin h-5 w-5 text-[#f5b400]"
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              ></circle>
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
              ></path>
            </svg>
            <span className="text-white/85 text-sm font-medium">Uploading...</span>
          </div>
          <p className="text-white/60 text-sm">{currentFile}</p>
        </div>
      )}

      {uploadStatus === 'success' && currentFile && (
        <div className="space-y-3">
          <div className="flex items-center justify-center gap-2">
            <svg
              className="h-5 w-5 text-green-600"
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M5 13l4 4L19 7"
              />
            </svg>
            <span className="text-green-600 text-sm font-medium">Upload complete</span>
          </div>
          <p className="text-white/60 text-sm">{currentFile}</p>
        </div>
      )}

      {uploadStatus === 'error' && (
        <div className="space-y-3">
          <div className="flex items-center justify-center gap-2">
            <svg
              className="h-5 w-5 text-red-500"
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
            <span className="text-red-400 text-sm font-medium">Upload failed</span>
          </div>
          {errorMessage && <p className="text-red-400 text-sm">{errorMessage}</p>}
          {currentFile && <p className="text-white0 text-sm">{currentFile}</p>}
        </div>
      )}
    </div>
  );
}
