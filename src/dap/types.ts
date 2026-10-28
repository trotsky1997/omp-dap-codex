export type Json = Record<string, any>;
export interface DapRequestMessage {
  seq: number;
  type: "request";
  command: string;
  arguments?: unknown;
}
export interface DapResponseMessage {
  seq: number;
  type: "response";
  request_seq: number;
  success: boolean;
  command: string;
  message?: string;
  body?: unknown;
}
export interface DapEventMessage {
  seq: number;
  type: "event";
  event: string;
  body?: unknown;
}
export interface DapCapabilities extends Json {
  supportsConfigurationDoneRequest?: boolean;
}
export interface DapInitializeArguments extends Json {
  adapterID: string;
}
export interface DapPendingRequest {
  command: string;
  resolve: (body: unknown) => void;
  reject: (error: Error) => void;
}
export interface AdapterConfig {
  command: string;
  args: string[];
  transport?: "stdio" | "tcp-listen";
  languages?: string[];
  fileTypes?: string[];
  rootMarkers?: string[];
  launchDefaults?: Json;
  attachDefaults?: Json;
  acceptsDirectoryProgram?: boolean;
}
export interface DapResolvedAdapter extends AdapterConfig {
  name: string;
  resolvedCommand: string;
  connectMode?: "tcp";
}
