-- Send review comments and questions about the selected code to a Claude Code
-- session running in herdr, via `hc send` (works for the containerised `cc` too).
local M = {}

local hc = vim.fn.exepath("hc") ~= "" and "hc" or vim.fn.expand("~/.local/bin/hc")

-- The herdr terminal (e.g. "t112") comments go to, with its cwd for relative paths
local target = nil

local function claude_terminals()
  local res = vim.system({ hc, "ls", "--json" }, { text = true }):wait()
  if res.code ~= 0 then
    vim.notify("hc ls failed: " .. (res.stderr or ""), vim.log.levels.ERROR)
    return {}
  end
  local ok, data = pcall(vim.json.decode, res.stdout)
  if not ok then
    return {}
  end
  return vim.tbl_filter(function(t)
    return t.agent == "claude-code" and t.state == "live"
  end, data.terminals or {})
end

local function pick_target(on_pick)
  local terminals = claude_terminals()
  if #terminals == 0 then
    vim.notify("No live Claude session in herdr", vim.log.levels.WARN)
    return
  end
  vim.ui.select(terminals, {
    prompt = "Send review comments to",
    format_item = function(t)
      return string.format("%-20s %-8s %s", t.where, t.status or "", vim.fn.fnamemodify(t.cwd, ":~"))
    end,
  }, function(choice)
    if choice then
      target = choice
      if on_pick then
        on_pick()
      end
    end
  end)
end

local function with_target(fn)
  if target then
    for _, t in ipairs(claude_terminals()) do
      if t.address == target.address then
        target = t
        return fn()
      end
    end
  end
  pick_target(fn)
end

-- The file and commit the current window shows: diffview and fugitive windows can
-- show a file at some commit (also in worktrees), others the working tree
local function location(bufnr)
  local ok, lib = pcall(require, "diffview.lib")
  local view = ok and lib.get_current_view()
  if view and view.cur_layout then
    local win = vim.api.nvim_get_current_win()
    for _, w in ipairs(view.cur_layout.windows or {}) do
      if w.id == win and w.file then
        local rev = w.file.rev
        local commit = rev and rev.type == 2 and rev.commit or nil -- RevType.COMMIT
        return w.file.absolute_path, commit and commit:sub(1, 10)
      end
    end
  end
  local name = vim.api.nvim_buf_get_name(bufnr)
  if name:match("^fugitive://") then
    local commit = (vim.fn.FugitiveParse(name)[1] or ""):match("^(%x+):")
    return vim.fn.FugitiveReal(name), commit and commit:sub(1, 10)
  end
  return name, nil
end

local function relative(path, cwd)
  if cwd and path:sub(1, #cwd + 1) == cwd .. "/" then
    return path:sub(#cwd + 2)
  end
  return path
end

local function selected_range()
  local mode = vim.fn.mode()
  if mode == "v" or mode == "V" or mode == "\22" then
    local a, b = vim.fn.line("v"), vim.fn.line(".")
    vim.api.nvim_feedkeys(vim.keycode("<Esc>"), "nx", false)
    return math.min(a, b), math.max(a, b)
  end
  local l = vim.fn.line(".")
  return l, l
end

local function build_message(kind, text, ctx)
  local path = relative(ctx.path, target.cwd)
  local lines = ctx.first == ctx.last and tostring(ctx.first) or (ctx.first .. "-" .. ctx.last)
  local header = kind == "question" and "Review question (answer only, don't change code yet)"
    or "Review comment (please address)"
  local at = ctx.rev and (" (as of commit " .. ctx.rev .. ")") or ""
  return table.concat({
    string.format("%s on %s:%s%s:", header, path, lines, at),
    "```" .. ctx.ft,
    table.concat(ctx.code, "\n"),
    "```",
    text,
  }, "\n")
end

local function send(message)
  vim.system({ hc, "send", target.address, message }, { text = true }, function(res)
    vim.schedule(function()
      if res.code == 0 then
        vim.notify("Sent to Claude (" .. target.where .. ")")
      else
        vim.notify("hc send failed: " .. (res.stderr or res.stdout or ""), vim.log.levels.ERROR)
      end
    end)
  end)
end

-- A small floating window to write a (multi-line) comment in.
-- <C-s> sends it, q or <Esc> in normal mode cancels.
local function compose(title, on_submit)
  local buf = vim.api.nvim_create_buf(false, true)
  vim.bo[buf].filetype = "markdown"
  vim.bo[buf].bufhidden = "wipe"
  local width = math.min(90, math.floor(vim.o.columns * 0.7))
  local win = vim.api.nvim_open_win(buf, true, {
    relative = "cursor",
    row = 1,
    col = 0,
    width = width,
    height = 6,
    border = "rounded",
    title = " " .. title .. " ",
    footer = " <C-s> send · q cancel ",
    footer_pos = "right",
  })
  vim.wo[win].wrap = true
  local function close()
    if vim.api.nvim_win_is_valid(win) then
      vim.api.nvim_win_close(win, true)
    end
    vim.cmd.stopinsert()
  end
  local function submit()
    local text = vim.trim(table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n"))
    close()
    if text ~= "" then
      on_submit(text)
    end
  end
  vim.keymap.set({ "n", "i" }, "<C-s>", submit, { buffer = buf })
  vim.keymap.set("n", "q", close, { buffer = buf })
  vim.keymap.set("n", "<Esc>", close, { buffer = buf })
  vim.cmd.startinsert()
end

function M.comment(kind)
  local bufnr = vim.api.nvim_get_current_buf()
  local first, last = selected_range()
  local path, rev = location(bufnr)
  local ctx = {
    path = path,
    rev = rev,
    first = first,
    last = last,
    ft = vim.bo[bufnr].filetype,
    code = vim.api.nvim_buf_get_lines(bufnr, first - 1, last, false),
  }
  with_target(function()
    local title = (kind == "question" and "Question" or "Comment") .. " → " .. target.where
    compose(title, function(text)
      send(build_message(kind, text, ctx))
    end)
  end)
end

-- Lists the last <count> commits in diffview, each with its own diff
function M.history_last_commits()
  vim.cmd("DiffviewFileHistory --range=HEAD~" .. vim.v.count1 .. "..HEAD")
end

-- Opens one combined diff of the last <count> commits (and uncommitted changes)
function M.diff_last_commits()
  vim.cmd("DiffviewOpen HEAD~" .. vim.v.count1)
end

-- Opens diffview for everything on this branch since it left dev (or main)
function M.diff_branch()
  for _, base in ipairs { "origin/dev", "origin/main", "origin/master" } do
    local mb = vim.fn.systemlist { "git", "merge-base", "HEAD", base }
    if vim.v.shell_error == 0 and mb[1] then
      vim.cmd("DiffviewOpen " .. mb[1])
      return
    end
  end
  vim.notify("No origin/dev, origin/main or origin/master to compare with", vim.log.levels.WARN)
end

-- In diffview, focuses the file panel (1), the old side (2) or the new side (3)
-- if it's open. Returns false outside diffview.
function M.focus_diffview_window(i)
  local ok, lib = pcall(require, "diffview.lib")
  local view = ok and lib.get_current_view()
  if not view then
    return false
  end
  if i == 1 then
    if view.panel and view.panel:is_open() then
      view.panel:focus()
    end
  else
    local win = view.cur_layout and view.cur_layout[i == 2 and "a" or "b"]
    if win and win:is_valid() then
      win:focus()
    end
  end
  return true
end

function M.setup()
  local map = vim.keymap.set
  map({ "n", "x" }, "<leader>xc", function()
    M.comment("change")
  end, { desc = "claude: review [c]omment on selection" })
  map({ "n", "x" }, "<leader>xq", function()
    M.comment("question")
  end, { desc = "claude: [q]uestion about selection" })
  map("n", "<leader>xt", function()
    pick_target()
  end, { desc = "claude: pick [t]arget session" })
  map("n", "<leader>gv", M.history_last_commits, { desc = "[g]it diff[v]iew of last [count] commits, one by one" })
  map("n", "<leader>gV", M.diff_last_commits, { desc = "[g]it diff[V]iew of last [count] commits, combined" })
  map("n", "<leader>gm", M.diff_branch, { desc = "[g]it diffview of branch since [m]erge-base" })
end

return M
