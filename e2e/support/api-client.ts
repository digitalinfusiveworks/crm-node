/**
 * A small authenticated wrapper around Playwright's APIRequestContext.
 * Every call returns the raw APIResponse so specs assert status + body
 * explicitly (the same contract the Angular app relies on).
 */
import { APIRequestContext, APIResponse } from '@playwright/test';

export class ApiClient {
  constructor(private readonly request: APIRequestContext, public token?: string) {}

  private headers(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  get(url: string, params?: Record<string, string | number | boolean>): Promise<APIResponse> {
    return this.request.get(url, { headers: this.headers(), params });
  }
  post(url: string, data?: unknown): Promise<APIResponse> {
    return this.request.post(url, { headers: this.headers(), data: data ?? {} });
  }
  put(url: string, data?: unknown): Promise<APIResponse> {
    return this.request.put(url, { headers: this.headers(), data: data ?? {} });
  }
  patch(url: string, data?: unknown): Promise<APIResponse> {
    return this.request.patch(url, { headers: this.headers(), data: data ?? {} });
  }
  delete(url: string, data?: unknown): Promise<APIResponse> {
    return this.request.delete(url, { headers: this.headers(), data });
  }

  /** Returns a new client for the same context authenticated as someone else. */
  as(token: string): ApiClient {
    return new ApiClient(this.request, token);
  }
}
