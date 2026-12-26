/// Generates the lazy-loaded Zsh dialect hook script (`dialect.zsh`).
/// Zero overhead when dialect is Off (never sourced until `dialect.on` exists).
pub fn build_zsh_dialect_script(raw_prefix: &str) -> String {
    let escaped_prefix = escape_zsh_single(raw_prefix);
    format!(
        r#"# termi Phase 4B Zsh dialect hook (auto-generated; never modifies user dotfiles).
if [[ -z "${{_termi_dialect_active:-}}" ]]; then
  zmodload -F zsh/system b:sysopen 2>/dev/null || true
  zmodload zsh/datetime 2>/dev/null || true
  typeset -g _termi_dialect_active=1
  typeset -g _termi_dialect_installed=0
  typeset -g _termi_dialect_paused=0
  typeset -g _termi_req_id=0
  typeset -g _termi_buf_rev=0
  typeset -g _termi_fail_count=0
  typeset -g _termi_bypass_line=""
  typeset -g _termi_bypass_until=0
  typeset -g _termi_saved_buf=""
  typeset -g _termi_confirm_pending=0
  typeset -g _termi_accepted_seq=0
  typeset -g _termi_raw_prefix='{escaped_prefix}'
  typeset -g _termi_fd_w=""
  typeset -g _termi_fd_r=""

  # Pure-builtin JSON escaper: backslash first, then quote, newline, CR, tab, control chars.
  _termi_json_escape() {{
    local s="$1" out="" i ch code
    local LC_ALL=C
    s="${{s//\\/\\\\}}"
    s="${{s//\"/\\\"}}"
    s="${{s//$'\n'/\\n}}"
    s="${{s//$'\r'/\\r}}"
    s="${{s//$'\t'/\\t}}"
    if [[ "$s" == *[[:cntrl:]]* ]]; then
      for (( i = 1; i <= ${{#s}}; i++ )); do
        ch="${{s[i]}}"
        printf -v code '%d' "'$ch"
        if (( code < 32 )); then
          printf -v ch '\\u%04x' "$code"
        fi
        out+="$ch"
      done
      REPLY="$out"
    else
      REPLY="$s"
    fi
  }}

  _termi_json_get_str() {{
    local json="$1" key="$2" pat
    pat="\"${{key}}\":\"([^\"]*)\""
    if [[ "$json" =~ $pat ]]; then
      REPLY="${{match[1]}}"
      REPLY="${{REPLY//\\n/$'\n'}}"
      REPLY="${{REPLY//\\r/$'\r'}}"
      REPLY="${{REPLY//\\t/$'\t'}}"
      REPLY="${{REPLY//\\\"/\"}}"
      REPLY="${{REPLY//\\\\/\\}}"
      return 0
    fi
    REPLY=""
    return 1
  }}

  _termi_json_get_num() {{
    local json="$1" key="$2" pat
    pat="\"${{key}}\":([0-9]+)"
    if [[ "$json" =~ $pat ]]; then
      REPLY="${{match[1]}}"
      return 0
    fi
    REPLY=""
    return 1
  }}

  _termi_open_fifos() {{
    [[ -n "$_termi_fd_w" && -n "$_termi_fd_r" ]] && return 0
    [[ -p "${{_termi_session_dir}}/in.fifo" && -p "${{_termi_session_dir}}/out.fifo" ]] || return 1
    sysopen -o cloexec,nonblock -w -u _termi_fd_w "${{_termi_session_dir}}/in.fifo" 2>/dev/null || return 1
    sysopen -o cloexec,nonblock -r -u _termi_fd_r "${{_termi_session_dir}}/out.fifo" 2>/dev/null || {{
      exec {{_termi_fd_w}}>&-
      _termi_fd_w=""
      return 1
    }}
    return 0
  }}

  _termi_close_fifos() {{
    [[ -n "$_termi_fd_w" ]] && exec {{_termi_fd_w}}>&- 2>/dev/null
    [[ -n "$_termi_fd_r" ]] && exec {{_termi_fd_r}}<&- 2>/dev/null
    _termi_fd_w=""
    _termi_fd_r=""
  }}

  _termi_dialect_teardown() {{
    _termi_close_fifos
    if (( _termi_dialect_installed )) && (( $+widgets[_termi_orig_accept_line] )); then
      zle -A _termi_orig_accept_line accept-line 2>/dev/null || true
    fi
    _termi_dialect_installed=0
    _termi_dialect_active=0
    _termi_dialect_loaded=0
    _termi_confirm_pending=0
    _termi_bypass_line=""
    _termi_bypass_until=0
  }}

  _termi_send_control() {{
    local ev="$1"
    _termi_open_fifos || return 0
    local REPLY esc_tok esc_inst
    _termi_json_escape "${{_termi_token:-}}"
    esc_tok="$REPLY"
    _termi_json_escape "${{_termi_pty_instance_id:-}}"
    esc_inst="$REPLY"
    printf '{{"v":1,"event":"%s","token":"%s","ptyInstanceId":"%s","bufRevision":%d}}\n' \
      "$ev" "$esc_tok" "$esc_inst" "$_termi_buf_rev" >&"$_termi_fd_w" 2>/dev/null || true
  }}

  _termi_clear_bypass() {{
    _termi_bypass_line=""
    _termi_bypass_until=0
  }}

  _termi_dialect_line_init() {{
    _termi_buf_rev=$(( _termi_buf_rev + 1 ))
    _termi_clear_bypass
    if (( _termi_confirm_pending )); then
      _termi_confirm_pending=0
      _termi_send_control "prompt_changed"
    fi
  }}

  _termi_dialect_pre_redraw() {{
    (( ZSH_SUBSHELL == 0 && $$ == _termi_shim_pid )) || return 0
    if (( _termi_confirm_pending )) && [[ -n "$BUFFER" ]]; then
      _termi_confirm_pending=0
      _termi_buf_rev=$(( _termi_buf_rev + 1 ))
      _termi_clear_bypass
      _termi_send_control "prompt_changed"
    fi
  }}

  _termi_dialect_precmd() {{
    if [[ ! -f "${{_termi_session_dir}}/dialect.on" ]]; then
      (( _termi_dialect_active )) && _termi_dialect_teardown
      return 0
    fi
    if (( ! _termi_dialect_installed && ! _termi_dialect_paused )); then
      _termi_dialect_installed=1
      if (( ! $+widgets[_termi_orig_accept_line] )); then
        zle -A accept-line _termi_orig_accept_line
      fi
      zle -N accept-line _termi_accept_line
      autoload -Uz add-zle-hook-widget 2>/dev/null && add-zle-hook-widget line-pre-redraw _termi_dialect_pre_redraw 2>/dev/null || true
      _termi_accepted_seq=$_termi_prompt_seq
      return 0
    fi
    # Behavioral conflict detection: if another plugin replaced accept-line, pause cleanly.
    if (( _termi_dialect_installed && ! _termi_dialect_paused )); then
      local cur_widget="${{widgets[accept-line]:-}}"
      if [[ "$cur_widget" != "user:_termi_accept_line" ]]; then
        _termi_dialect_paused=1
        _termi_send_control "conflict_paused"
        print -P '%F{{yellow}}[termi] Dialect paused: accept-line overridden by another plugin%f'
      elif (( _termi_prompt_seq > _termi_accepted_seq + 2 )); then
        _termi_dialect_paused=1
        _termi_send_control "conflict_paused"
        print -P '%F{{yellow}}[termi] Dialect paused: accept-line bypassed%f'
      fi
    fi
  }}

  _termi_accept_line() {{
    _termi_accepted_seq=$_termi_prompt_seq
    # Guard subshells, multiline continuation, completion context, and paused state.
    if (( ZSH_SUBSHELL != 0 || $$ != _termi_shim_pid || _termi_dialect_paused )) \
       || [[ -n "$PREBUFFER" || "$CONTEXT" != "start" || -z "$BUFFER" ]]; then
      zle _termi_orig_accept_line
      return
    fi

    if [[ ! -f "${{_termi_session_dir}}/dialect.on" ]]; then
      _termi_dialect_teardown
      zle _termi_orig_accept_line
      return
    fi

    # Raw prefix bypass (default "::"): strip prefix and execute directly without IPC/hint.
    if [[ -n "$_termi_raw_prefix" && "$BUFFER" == "${{_termi_raw_prefix}}"* ]]; then
      BUFFER="${{BUFFER#$_termi_raw_prefix}}"
      _termi_clear_bypass
      print -s -- "$BUFFER"
      zle _termi_orig_accept_line
      return
    fi

    # Bound one-shot bypass after IPC timeout (exact line + 10 s TTL).
    local now=${{EPOCHSECONDS:-0}}
    if [[ -n "$_termi_bypass_line" && "$BUFFER" == "$_termi_bypass_line" && now -le _termi_bypass_until ]]; then
      _termi_clear_bypass
      print -s -- "$BUFFER"
      zle _termi_orig_accept_line
      return
    fi
    _termi_clear_bypass

    if ! _termi_open_fifos; then
      _termi_fail_count=$(( _termi_fail_count + 1 ))
      _termi_bypass_line="$BUFFER"
      _termi_bypass_until=$(( now + 10 ))
      zle -M "[termi] Dialect IPC unavailable; press Enter again to run raw"
      (( _termi_fail_count >= 3 )) && _termi_dialect_paused=1
      return
    fi

    # Drain any stale bytes before sending; honor disable frame cleanly.
    local _d
    while IFS= read -r -t 0 -u "$_termi_fd_r" _d 2>/dev/null; do
      if [[ "$_d" == *'"action":"disable"'* ]]; then
        _termi_dialect_teardown
        zle _termi_orig_accept_line
        return
      fi
    done

    _termi_req_id=$(( _termi_req_id + 1 ))
    _termi_buf_rev=$(( _termi_buf_rev + 1 ))
    local sent_id=$_termi_req_id
    local REPLY esc_tok esc_inst esc_line esc_cwd esc_dial frame
    _termi_json_escape "${{_termi_token:-}}"
    esc_tok="$REPLY"
    _termi_json_escape "${{_termi_pty_instance_id:-}}"
    esc_inst="$REPLY"
    _termi_json_escape "${{_termi_input_dialect:-powershell}}"
    esc_dial="$REPLY"
    _termi_json_escape "$BUFFER"
    esc_line="$REPLY"
    _termi_json_escape "$PWD"
    esc_cwd="$REPLY"

    frame="{{\"v\":1,\"reqId\":${{sent_id}},\"token\":\"${{esc_tok}}\",\"ptyInstanceId\":\"${{esc_inst}}\",\"dialect\":\"${{esc_dial}}\",\"target\":\"zsh\",\"line\":\"${{esc_line}}\",\"cwd\":\"${{esc_cwd}}\",\"promptSeq\":${{_termi_prompt_seq}},\"bufRevision\":${{_termi_buf_rev}}}}"
    if (( ${{#frame}} > 16384 )); then
      _termi_bypass_line="$BUFFER"
      _termi_bypass_until=$(( now + 10 ))
      zle -M "[termi] Command too large for dialect IPC; press Enter again to run raw"
      return
    fi

    if ! printf '%s\n' "$frame" >&"$_termi_fd_w" 2>/dev/null; then
      _termi_close_fifos
      _termi_fail_count=$(( _termi_fail_count + 1 ))
      _termi_bypass_line="$BUFFER"
      _termi_bypass_until=$(( now + 10 ))
      zle -M "[termi] Dialect IPC write failed; press Enter again to run raw"
      (( _termi_fail_count >= 3 )) && _termi_dialect_paused=1
      return
    fi

    # Wait up to 25 ms for matching reqId response.
    local resp="" got_id="" matched=0 tries=0
    while (( tries < 4 )); do
      tries=$(( tries + 1 ))
      if IFS= read -r -t 0.025 -u "$_termi_fd_r" resp 2>/dev/null; then
        if [[ "$resp" == *'"action":"disable"'* ]]; then
          _termi_dialect_teardown
          zle _termi_orig_accept_line
          return
        fi
        _termi_json_get_num "$resp" "reqId"
        got_id="$REPLY"
        if [[ "$got_id" == "$sent_id" ]]; then
          matched=1
          break
        fi
      else
        break
      fi
    done

    if (( ! matched )); then
      _termi_fail_count=$(( _termi_fail_count + 1 ))
      _termi_bypass_line="$BUFFER"
      _termi_bypass_until=$(( now + 10 ))
      zle -M "[termi] Dialect timed out; press Enter again to run raw"
      if (( _termi_fail_count >= 3 )); then
        _termi_dialect_paused=1
        _termi_send_control "conflict_paused"
      fi
      return
    fi

    _termi_fail_count=0
    local action="" rewritten=""
    _termi_json_get_str "$resp" "action"
    action="$REPLY"

    case "$action" in
      disable)
        _termi_dialect_teardown
        zle _termi_orig_accept_line
        ;;
      replace)
        _termi_json_get_str "$resp" "rewritten"
        rewritten="$REPLY"
        if [[ -n "$rewritten" ]]; then
          BUFFER="$rewritten"
          print -s -- "$rewritten"
        fi
        zle _termi_orig_accept_line
        ;;
      confirm)
        _termi_saved_buf="$BUFFER"
        _termi_confirm_pending=1
        BUFFER=""
        zle -M "[termi] Awaiting confirmation in termi..."
        ;;
      *)
        print -s -- "$BUFFER"
        zle _termi_orig_accept_line
        ;;
    esac
  }}

  TRAPINT() {{
    if (( _termi_confirm_pending )); then
      _termi_confirm_pending=0
      _termi_buf_rev=$(( _termi_buf_rev + 1 ))
      _termi_send_control "prompt_changed"
    fi
    _termi_clear_bypass
    return $(( 128 + $1 ))
  }}
fi
"#
    )
}

/// Generates the lazy-loaded PowerShell dialect hook script (`dialect.ps1`).
/// Uses PS 5.1-safe hand-rolled JSON escaping/parsing (no `System.Text.Json`) and
/// `PipeOptions::Asynchronous` + `Task.WhenAny` timeouts.
pub fn build_powershell_dialect_script(raw_prefix: &str, pipe_name: &str) -> String {
    let escaped_prefix = raw_prefix.replace('\'', "''");
    let short_pipe = pipe_name
        .strip_prefix(r"\\.\pipe\")
        .unwrap_or(pipe_name)
        .replace('\'', "''");
    format!(
        r#"# termi Phase 4B PowerShell dialect hook (PS 5.1 + PS 7 safe, hand-rolled JSON).
if (-not $script:_termiDialectActive) {{
  $script:_termiDialectActive = $true
  $script:_termiDialectPaused = $false
  $script:_termiShimPid = $PID
  $script:_termiPipeShort = '{short_pipe}'
  $script:_termiRawPrefix = '{escaped_prefix}'
  $script:_termiReqId = 0
  $script:_termiBufRev = 0
  $script:_termiFailCount = 0
  $script:_termiBypassLine = $null
  $script:_termiBypassUntil = [DateTime]::MinValue
  $script:_termiPipe = $null
  $script:_termiReader = $null
  $script:_termiWriter = $null
  $script:_termiOrigEnterFn = 'AcceptLine'

  function script:_termiJsonEsc([string]$s) {{
    if ($null -eq $s) {{ return '' }}
    $s = $s.Replace('\','\\').Replace('"','\"').Replace("`n",'\n').Replace("`r",'\r').Replace("`t",'\t')
    return $s
  }}

  function script:_termiJsonGetStr([string]$json, [string]$key) {{
    $m = [regex]::Match($json, '"' + [regex]::Escape($key) + '":"((?:\\.|[^"\\])*)"')
    if (-not $m.Success) {{ return $null }}
    $v = $m.Groups[1].Value
    return $v.Replace('\n',"`n").Replace('\r',"`r").Replace('\t',"`t").Replace('\"','"').Replace('\\','\')
  }}

  function script:_termiJsonGetNum([string]$json, [string]$key) {{
    $m = [regex]::Match($json, '"' + [regex]::Escape($key) + '":(\d+)')
    if ($m.Success) {{ return [int]$m.Groups[1].Value }}
    return -1
  }}

  function script:_termiClosePipe {{
    foreach ($obj in @($script:_termiReader, $script:_termiWriter, $script:_termiPipe)) {{
      if ($null -ne $obj) {{ try {{ $obj.Dispose() }} catch {{}} }}
    }}
    $script:_termiReader = $null
    $script:_termiWriter = $null
    $script:_termiPipe = $null
  }}

  function script:_termiEnsurePipe {{
    if ($null -ne $script:_termiPipe -and $script:_termiPipe.IsConnected) {{ return $true }}
    _termiClosePipe
    try {{
      $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', $script:_termiPipeShort, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::Asynchronous)
      $pipe.Connect(60)
      $script:_termiPipe = $pipe
      $script:_termiReader = New-Object System.IO.StreamReader($pipe, [System.Text.Encoding]::UTF8, $false, 4096, $true)
      $script:_termiWriter = New-Object System.IO.StreamWriter($pipe, (New-Object System.Text.UTF8Encoding($false)), 4096, $true)
      $script:_termiWriter.AutoFlush = $true
      return $true
    }} catch {{
      _termiClosePipe
      return $false
    }}
  }}

  function script:_termiUnhook {{
    _termiClosePipe
    $script:_termiDialectActive = $false
    $script:_termiDialectLoaded = $false
    if (Get-Module PSReadLine) {{
      try {{
        Set-PSReadLineKeyHandler -Key Enter -Function $script:_termiOrigEnterFn -ErrorAction SilentlyContinue
      }} catch {{}}
    }}
  }}

  function script:_termiHandleEnter {{
    $line = $null
    $cursor = 0
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)

    if ($script:_termiDialectPaused -or $PID -ne $script:_termiShimPid -or [string]::IsNullOrEmpty($line)) {{
      [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      return
    }}

    if ($script:_termiShimDir -and -not [IO.File]::Exists((Join-Path $script:_termiShimDir 'dialect.on'))) {{
      _termiUnhook
      [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      return
    }}

    # Pass through during MenuComplete / prediction list selection (when detectable).
    try {{
      $rlType = [Microsoft.PowerShell.PSConsoleReadLine]
      $instField = $rlType.GetField('_singleton', [System.Reflection.BindingFlags]'NonPublic,Static')
      if ($instField) {{
        $inst = $instField.GetValue($null)
        if ($inst) {{
          $menuActive = $rlType.GetProperty('InMenuComplete', [System.Reflection.BindingFlags]'NonPublic,Instance')
          if ($menuActive -and $menuActive.GetValue($inst)) {{
            [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
            return
          }}
          $predActive = $rlType.GetField('_prediction', [System.Reflection.BindingFlags]'NonPublic,Instance')
          if ($predActive) {{
            $pred = $predActive.GetValue($inst)
            if ($pred -and $pred.PSObject.Properties['ListViewActive'] -and $pred.ListViewActive) {{
              [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
              return
            }}
          }}
        }}
      }}
    }} catch {{}}

    # Skip incomplete multiline blocks so native continuation works cleanly.
    $tokens = $null; $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseInput($line, [ref]$tokens, [ref]$errors)
    if ($errors -and ($errors | Where-Object {{ $_.IncompleteInput }})) {{
      [Microsoft.PowerShell.PSConsoleReadLine]::InsertLineBelow()
      return
    }}

    # Raw prefix bypass: strip prefix and run directly with zero IPC.
    if ($script:_termiRawPrefix -and $line.StartsWith($script:_termiRawPrefix)) {{
      $stripped = $line.Substring($script:_termiRawPrefix.Length)
      [Microsoft.PowerShell.PSConsoleReadLine]::Replace(0, $line.Length, $stripped)
      $script:_termiBypassLine = $null
      [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      return
    }}

    # One-shot bypass after timeout (exact line + 10 s TTL).
    $now = [DateTime]::UtcNow
    if ($null -ne $script:_termiBypassLine -and $line -eq $script:_termiBypassLine -and $now -le $script:_termiBypassUntil) {{
      $script:_termiBypassLine = $null
      [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      return
    }}
    $script:_termiBypassLine = $null

    if (-not (_termiEnsurePipe)) {{
      $script:_termiFailCount++
      $script:_termiBypassLine = $line
      $script:_termiBypassUntil = $now.AddSeconds(10)
      if ($script:_termiFailCount -ge 3) {{ $script:_termiDialectPaused = $true }}
      Write-Host "`n[termi] Dialect IPC unavailable; press Enter again to run raw" -ForegroundColor DarkYellow
      return
    }}

    $script:_termiReqId++
    $script:_termiBufRev++
    $sentId = $script:_termiReqId
    $cwd = if ($PWD.Provider.Name -eq 'FileSystem') {{ $PWD.ProviderPath }} else {{ '' }}
    $frame = '{{"v":1,"reqId":' + $sentId + ',"token":"' + (_termiJsonEsc $script:_termiToken) + '","ptyInstanceId":"' + (_termiJsonEsc $script:_termiPtyInst) + '","dialect":"' + (_termiJsonEsc $script:_termiInDialect) + '","target":"pwsh","line":"' + (_termiJsonEsc $line) + '","cwd":"' + (_termiJsonEsc $cwd) + '","promptSeq":' + $script:_termiPromptSeq + ',"bufRevision":' + $script:_termiBufRev + '}}'
    if ([System.Text.Encoding]::UTF8.GetByteCount($frame) -gt 65536) {{
      $script:_termiBypassLine = $line
      $script:_termiBypassUntil = $now.AddSeconds(10)
      return
    }}

    try {{
      $script:_termiWriter.WriteLine($frame)
      $readTask = $script:_termiReader.ReadLineAsync()
      $delayTask = [System.Threading.Tasks.Task]::Delay(60)
      $done = [System.Threading.Tasks.Task]::WhenAny($readTask, $delayTask).GetAwaiter().GetResult()
      if ($done -ne $readTask) {{
        throw [System.TimeoutException]::new('Dialect IPC timed out')
      }}
      $resp = $readTask.GetAwaiter().GetResult()
      if ([string]::IsNullOrEmpty($resp)) {{ throw [System.IO.IOException]::new('Pipe closed') }}
    }} catch {{
      _termiClosePipe
      $script:_termiFailCount++
      $script:_termiBypassLine = $line
      $script:_termiBypassUntil = $now.AddSeconds(10)
      if ($script:_termiFailCount -ge 3) {{ $script:_termiDialectPaused = $true }}
      Write-Host "`n[termi] Dialect timed out; press Enter again to run raw" -ForegroundColor DarkYellow
      return
    }}

    $script:_termiFailCount = 0
    $action = _termiJsonGetStr $resp 'action'
    $gotId = _termiJsonGetNum $resp 'reqId'
    if ($action -eq 'disable') {{
      _termiUnhook
      [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      return
    }}
    if ($gotId -ne $sentId) {{
      $script:_termiBypassLine = $line
      $script:_termiBypassUntil = $now.AddSeconds(10)
      return
    }}

    switch ($action) {{
      'replace' {{
        $rew = _termiJsonGetStr $resp 'rewritten'
        if ($rew) {{ [Microsoft.PowerShell.PSConsoleReadLine]::Replace(0, $line.Length, $rew) }}
        [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      }}
      'confirm' {{
        [Microsoft.PowerShell.PSConsoleReadLine]::Replace(0, $line.Length, '')
      }}
      default {{
        [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      }}
    }}
  }}

  $rl = Get-Module PSReadLine
  if ($rl -and $rl.Version.Major -ge 2) {{
    $existing = Get-PSReadLineKeyHandler -Key Enter -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($existing -and $existing.Function) {{ $script:_termiOrigEnterFn = $existing.Function }}
    Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {{ param($key, $arg) _termiHandleEnter }}
    if ($script:_termiOrigEnterFn -eq 'AcceptLine') {{
      Set-PSReadLineKeyHandler -Chord 'Ctrl+m' -ScriptBlock {{ param($key, $arg) _termiHandleEnter }} -ErrorAction SilentlyContinue
    }}
    try {{
      Set-PSReadLineKeyHandler -ViMode Insert -Key Enter -ScriptBlock {{ param($key, $arg) _termiHandleEnter }} -ErrorAction SilentlyContinue
    }} catch {{}}
  }}
}}
"#
    )
}

fn escape_zsh_single(s: &str) -> String {
    s.replace('\'', "'\\''")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zsh_hook_includes_required_guards_and_drain_loop() {
        let script = build_zsh_dialect_script("::");
        assert!(script.contains("sysopen -o cloexec,nonblock"));
        assert!(script.contains("zle -A accept-line _termi_orig_accept_line"));
        assert!(script.contains("read -r -t 0 -u"));
        assert!(script.contains("read -r -t 0.025"));
        assert!(script.contains("16384"));
        assert!(script.contains("ZSH_SUBSHELL != 0"));
        assert!(script.contains("$$ != _termi_shim_pid"));
        assert!(script.contains("_termi_saved_buf=\"$BUFFER\""));
        assert!(script.contains("_termi_bypass_line=\"$BUFFER\""));
        assert!(script.contains("print -s --"));
    }

    #[test]
    fn powershell_hook_is_ps51_safe_and_uses_async_pipe() {
        let script = build_powershell_dialect_script("::", r"\\.\pipe\termi-1-1-abcd");
        assert!(!script.contains("System.Text.Json"));
        assert!(script.contains("PipeOptions]::Asynchronous"));
        assert!(script.contains("Task]::WhenAny"));
        assert!(script.contains("Parser]::ParseInput"));
        assert!(script.contains("Version.Major -ge 2"));
        assert!(script.contains("ViMode Insert"));
    }
}
