import { useMock } from '../config.js';
import { deepseekProvider } from './deepseek.js';
import { mockProvider } from './mock.js';
import type { LLMProvider } from '../types.js';

export const provider: LLMProvider = useMock ? mockProvider : deepseekProvider;
