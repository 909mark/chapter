import type {
  UserLogin,
  UserRegistration,
  AuthResponse,
  UserProfile,
  UserSettings,
  TTSProviderInfo,
  TTSVoice,
  TTSProvidersResponse,
  TTSVoicesResponse,
  TTSHealthResponse,
  BookAudioStatus,
  AudioJobStatus,
  AudioGenerationJob,
  NotificationItem,
  NotificationsResponse,
  AlternativeCover,
  WatchedFolder,
  CreateWatchedFolderRequest,
  UpdateWatchedFolderRequest,
  ScanResult,
  FolderScanStatus,
} from '@chapter/types';

const API_URL = process.env.NEXT_PUBLIC_API_URL || '/api';

class APIClient {
  private token: string | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      this.token = localStorage.getItem('chapter_token');
    }
  }

  getToken(): string | null {
    if (!this.token && typeof window !== 'undefined') {
      this.token = localStorage.getItem('chapter_token');
    }
    return this.token;
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const token = this.getToken();
    const headers: Record<string, string> = {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${API_URL}${endpoint}`, {
      ...options,
      headers,
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || `Request failed: ${response.statusText}`);
    }

    if (response.status === 204) {
      return {} as T;
    }

    return response.json();
  }

  setToken(token: string) {
    this.token = token;
    if (typeof window !== 'undefined') {
      localStorage.setItem('chapter_token', token);
    }
  }

  clearToken() {
    this.token = null;
    if (typeof window !== 'undefined') {
      localStorage.removeItem('chapter_token');
    }
  }

  getEventsUrl(): string | null {
    const token = this.getToken();
    if (!token) return null;
    return `${API_URL}/events?token=${encodeURIComponent(token)}`;
  }

  async register(data: UserRegistration): Promise<AuthResponse> {
    const response = await this.request<AuthResponse>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    });
    this.setToken(response.token);
    return response;
  }

  async login(data: UserLogin): Promise<AuthResponse> {
    const response = await this.request<AuthResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(data),
    });
    this.setToken(response.token);
    return response;
  }

  async getCurrentUser(): Promise<UserProfile> {
    return this.request<UserProfile>('/auth/me');
  }

  logout() {
    this.clearToken();
  }

  async getBooks(): Promise<any[]> {
    return this.request<any[]>('/books');
  }

  async uploadBook(file: File): Promise<any> {
    const formData = new FormData();
    formData.append('file', file);

    const token = this.getToken();
    const headers: HeadersInit = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${API_URL}/books`, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Upload failed' }));
      throw new Error(error.error || 'Upload failed');
    }

    return response.json();
  }

  async getBook(bookId: string): Promise<any> {
    return this.request<any>(`/books/${bookId}`);
  }

  async getBookStructure(bookId: string): Promise<any> {
    return this.request<any>(`/books/${bookId}/structure`);
  }

  async getChapter(bookId: string, chapterIndex: number): Promise<any> {
    return this.request<any>(`/books/${bookId}/chapter/${chapterIndex}`);
  }

  async getCover(bookId: string): Promise<Blob> {
    const token = this.getToken();
    const headers: HeadersInit = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${API_URL}/books/${bookId}/cover`, {
      headers,
    });

    if (!response.ok) {
      throw new Error('Failed to fetch cover');
    }

    return response.blob();
  }

  async deleteBook(bookId: string): Promise<void> {
    await this.request<void>(`/books/${bookId}`, {
      method: 'DELETE',
    });
  }

  async getEpubFile(bookId: string): Promise<ArrayBuffer> {
    const token = this.getToken();
    const headers: HeadersInit = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`/api/books/${bookId}/epub`, {
      headers,
    });

    if (!response.ok) {
      throw new Error('Failed to fetch EPUB file');
    }

    return response.arrayBuffer();
  }

  getEpubUrl(bookId: string): string {
    const token = this.getToken();
    const params = token ? `?token=${encodeURIComponent(token)}` : '';
    return `/api/books/${bookId}/epub${params}`;
  }

  async getAlternativeCovers(bookId: string): Promise<AlternativeCover[]> {
    return this.request<AlternativeCover[]>(`/books/${bookId}/covers/alternatives`);
  }

  async updateBookCover(bookId: string, coverUrl: string): Promise<void> {
    await this.request<void>(`/books/${bookId}/cover`, {
      method: 'PUT',
      body: JSON.stringify({ coverUrl }),
    });
  }

  async updateBookMetadata(
    bookId: string,
    metadata: {
      title?: string;
      author?: string;
      isbn?: string;
      publisher?: string;
      language?: string;
      description?: string;
      publishedYear?: string;
      coverUrl?: string;
    }
  ): Promise<void> {
    await this.request<void>(`/books/${bookId}`, {
      method: 'PATCH',
      body: JSON.stringify(metadata),
    });
  }

  async toggleFavorite(bookId: string, isFavorite: boolean): Promise<void> {
    await this.request<void>(`/books/${bookId}/favorite`, {
      method: 'PUT',
      body: JSON.stringify({ isFavorite }),
    });
  }

  async getProgress(bookId: string): Promise<any> {
    return this.request<any>(`/progress/${bookId}`);
  }

  async updateProgress(bookId: string, progress: any): Promise<any> {
    return this.request<any>(`/progress/${bookId}`, {
      method: 'PUT',
      body: JSON.stringify(progress),
    });
  }

  // Provider-agnostic TTS endpoints
  async getTTSProviders(): Promise<TTSProvidersResponse> {
    return this.request<TTSProvidersResponse>('/tts/providers');
  }

  async getVoices(providerId?: string): Promise<TTSVoicesResponse> {
    const query = providerId ? `?providerId=${encodeURIComponent(providerId)}` : '';
    return this.request<TTSVoicesResponse>(`/tts/voices${query}`);
  }

  async getTTSHealth(): Promise<TTSHealthResponse> {
    return this.request<TTSHealthResponse>('/tts/health');
  }

  async previewVoice(params: {
    providerId?: string;
    voiceId: string;
    settings?: Record<string, unknown>;
    text?: string;
  }): Promise<Blob> {
    const token = this.getToken();
    const headers: HeadersInit = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${API_URL}/tts/preview`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to generate voice preview' }));
      throw new Error(error.error || 'Failed to generate voice preview');
    }

    return response.blob();
  }

  async getBookAudioStatus(bookId: string): Promise<BookAudioStatus> {
    return this.request<BookAudioStatus>(`/tts/books/${bookId}/status`);
  }

  async getAudioChunks(bookId: string, chapterId: string): Promise<any[]> {
    return this.request<any[]>(`/tts/chapters/${bookId}/${chapterId}`);
  }

  async generateChunk(
    bookId: string,
    chapterId: string,
    chunkIndex: number,
    params: {
      providerId?: string;
      voiceId: string;
      settings?: Record<string, unknown>;
    }
  ): Promise<any> {
    return this.request<any>(`/tts/chapters/${bookId}/${chapterId}/chunk/${chunkIndex}`, {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  // Async Audio Generation Jobs
  async createAudioJobs(params: {
    bookId: string;
    chapterIds: string[];
    providerId?: string;
    voiceId?: string;
    settings?: Record<string, unknown>;
  }): Promise<{ jobs: AudioGenerationJob[] }> {
    return this.request<{ jobs: AudioGenerationJob[] }>('/tts/jobs', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  async getAudioJobs(filters?: {
    bookId?: string;
    status?: AudioJobStatus;
  }): Promise<AudioGenerationJob[]> {
    const searchParams = new URLSearchParams();
    if (filters?.bookId) searchParams.set('bookId', filters.bookId);
    if (filters?.status) searchParams.set('status', filters.status);
    const query = searchParams.toString() ? `?${searchParams.toString()}` : '';
    const data = await this.request<{ jobs: AudioGenerationJob[] } | AudioGenerationJob[]>(
      `/tts/jobs${query}`
    );
    return Array.isArray(data) ? data : data.jobs || [];
  }

  async getAudioJob(jobId: string): Promise<AudioGenerationJob> {
    const data = await this.request<{ job: AudioGenerationJob } | AudioGenerationJob>(
      `/tts/jobs/${jobId}`
    );
    return 'job' in data ? data.job : data;
  }

  async cancelAudioJob(jobId: string): Promise<void> {
    await this.request<void>(`/tts/jobs/${jobId}`, {
      method: 'DELETE',
    });
  }

  // Notifications
  async getNotifications(): Promise<NotificationsResponse> {
    return this.request<NotificationsResponse>('/notifications');
  }

  async markNotificationRead(id: string): Promise<void> {
    await this.request<void>(`/notifications/${id}/read`, {
      method: 'PATCH',
    });
  }

  async markAllNotificationsRead(): Promise<void> {
    await this.request<void>('/notifications/read-all', {
      method: 'POST',
    });
  }

  async getAudioCacheStats(): Promise<{
    totalEntries: number;
    totalSize: number;
    totalSizeMB: number;
    maxSize: number;
    maxSizeMB: number;
    utilizationPercent: number;
    recentEntries: number;
  }> {
    return this.request('/tts/cache/stats');
  }

  async clearAudioCache(): Promise<{ success: boolean; message: string }> {
    return this.request('/tts/cache', { method: 'DELETE' });
  }

  async getUserSettings(): Promise<UserSettings> {
    return this.request<UserSettings>('/users/me/settings');
  }

  async updateTTSConfig(config: {
    providerId?: string;
    voiceId?: string;
    settings?: Record<string, unknown>;
  }): Promise<void> {
    await this.request<void>('/users/me/tts-config', {
      method: 'PUT',
      body: JSON.stringify(config),
    });
  }

  async getWatchedFolders(): Promise<WatchedFolder[]> {
    return this.request<WatchedFolder[]>('/library/folders');
  }

  async createWatchedFolder(data: CreateWatchedFolderRequest): Promise<WatchedFolder> {
    return this.request<WatchedFolder>('/library/folders', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateWatchedFolder(
    folderId: string,
    data: UpdateWatchedFolderRequest
  ): Promise<WatchedFolder> {
    return this.request<WatchedFolder>(`/library/folders/${folderId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async deleteWatchedFolder(folderId: string): Promise<void> {
    await this.request<void>(`/library/folders/${folderId}`, {
      method: 'DELETE',
    });
  }

  async scanFolder(folderId: string): Promise<ScanResult> {
    return this.request<ScanResult>(`/library/folders/${folderId}/scan`, {
      method: 'POST',
    });
  }

  async scanAllFolders(): Promise<ScanResult[]> {
    return this.request<ScanResult[]>('/library/scan-all', {
      method: 'POST',
    });
  }

  async getFolderScanStatus(folderId: string): Promise<FolderScanStatus> {
    return this.request<FolderScanStatus>(`/library/folders/${folderId}/status`);
  }

  async getMetadataStats(): Promise<{
    totalBooks: number;
    bloatedBooks: number;
    estimatedBloatMB: number;
  }> {
    return this.request('/books/maintenance/metadata-stats');
  }

  async cleanMetadata(): Promise<{ cleaned: number }> {
    return this.request('/books/maintenance/clean-metadata', { method: 'POST' });
  }
}

export const apiClient = new APIClient();
