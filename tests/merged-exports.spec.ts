import { describe, expect, it } from 'vitest'
import * as acp from '../src/index.ts'

describe('merged exports', () => {
  it('exports the ACP surface', () => {
    expect(typeof acp.AcpClient).toBe('function')
    expect(typeof acp.projectTurn).toBe('function')
    expect(typeof acp.installAcpDispatch).toBe('function')
  })

  it('exports the dialects this plugin still drives', () => {
    expect(acp.claudeDialect).toBeDefined()
    expect(acp.cursorDialect).toBeDefined()
    expect(acp.qoderDialect).toBeDefined()
  })

  it('no model-row client is re-exported any more', () => {
    // zcode / minimax 两条模型行已拆成独立仓（dsh-zcode / dsh-minimax）；本包若
    // 还有一份同名导出，装回去就会双注册同一个 provider。
    for (const name of [
      'decryptCredential', 'streamGlm', 'fetchCodingPlanQuota', 'BIGMODEL_CODING_PLAN_BASE',
      'buildAnthropicBody', 'reasoningFields', 'messagesUrl',
      'resolveCredential', 'streamMiniMax', 'fetchMiniMaxQuota', 'canDisableThinking',
      'miniMaxBuildAnthropicBody', 'miniMaxReasoningFields', 'miniMaxMessagesUrl', 'defaultMaxTokens',
    ]) {
      expect(name in acp, name).toBe(false)
    }
  })
})
