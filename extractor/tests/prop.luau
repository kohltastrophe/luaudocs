--- Pure-Luau property-based testing engine (zero external dependencies).
---
--- Uses a deterministic `bit32` `xoshiro128**` PRNG seeded by `LUAUDOCS_PBT_SEED`
--- (default `0x5eed1234`, or `"random"` for local fuzzing) and run count
--- `LUAUDOCS_PBT_RUNS` (default `60`). Generators read from a `ChoiceStream`,
--- enabling Conjecture-lite automatic shrinking (chunk deletion, integer
--- zeroing/halving, and adjacent swaps) on any failing counterexample.

local process = require("@std/process")
local harness = require("./harness")

local prop = {}

local DEFAULT_SEED = 0x5eed1234
local DEFAULT_RUNS = 60
local MAX_SHRINK_ATTEMPTS = 160

local IDENT_HEAD = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_"
local IDENT_TAIL = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
local PRINTABLE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.,:;!?/()[]{}<>\"'\\|`~@#$%^&*+="

--- 32-bit SplitMix step used to expand a single 32-bit seed into xoshiro state.
local function splitmix32(x: number): (number, number)
	local s = bit32.band(x + 0x9e3779b9, 0xffffffff)
	local z = s
	z = bit32.bxor(z, bit32.rshift(z, 16))
	z = bit32.band(z * 0x85ebca6b, 0xffffffff)
	z = bit32.bxor(z, bit32.rshift(z, 13))
	z = bit32.band(z * 0xc2b2ae35, 0xffffffff)
	z = bit32.bxor(z, bit32.rshift(z, 16))
	return s, z
end

--- Deterministic FNV-1a 32-bit hash for string seeds and per-property salt.
local function hash32(text: string): number
	local h = 0x811c9dc5
	for i = 1, #text do
		h = bit32.bxor(h, string.byte(text, i))
		-- Split multiplication by 0x01000193 across 16-bit halves to keep exact 32-bit math in f64.
		local lo = bit32.band(h, 0xffff)
		local hi = bit32.rshift(h, 16)
		local prodLo = lo * 0x01000193
		local prodHi = bit32.band(hi * 0x0193, 0xffff) * 0x10000
		h = bit32.band(prodLo + prodHi, 0xffffffff)
	end
	return h
end

local function mul32(a: number, b: number): number
	local aLo = bit32.band(a, 0xffff)
	local aHi = bit32.rshift(a, 16)
	local bLo = bit32.band(b, 0xffff)
	local bHi = bit32.rshift(b, 16)
	return bit32.band(aLo * bLo + bit32.lshift(bit32.band(aLo * bHi + aHi * bLo, 0xffff), 16), 0xffffffff)
end

export type Rng = {
	nextU32: (self: Rng) -> number,
}

--- Deterministic 32-bit `xoshiro128**` PRNG.
function prop.newRng(seed: number): Rng
	local st = bit32.band(seed, 0xffffffff)
	local s0, s1, s2, s3
	st, s0 = splitmix32(st)
	st, s1 = splitmix32(st)
	st, s2 = splitmix32(st)
	st, s3 = splitmix32(st)
	if s0 == 0 and s1 == 0 and s2 == 0 and s3 == 0 then
		s0 = 0x6d2b79f5
	end
	return {
		nextU32 = function(_self: Rng): number
			local result = mul32(bit32.lrotate(mul32(s1, 5), 7), 9)
			local t = bit32.lshift(s1, 9)
			s2 = bit32.bxor(s2, s0)
			s3 = bit32.bxor(s3, s1)
			s1 = bit32.bxor(s1, s2)
			s0 = bit32.bxor(s0, s3)
			s2 = bit32.bxor(s2, t)
			s3 = bit32.lrotate(s3, 11)
			return result
		end,
	}
end

local function resolveBaseSeed(): number
	local env = (process :: any).env
	local raw = if type(env) == "table" then env.LUAUDOCS_PBT_SEED else nil
	if type(raw) ~= "string" or raw == "" then
		return DEFAULT_SEED
	end
	if raw == "random" then
		local t = math.floor(os.clock() * 1000000) + os.time() * 1315423911
		local _, mixed = splitmix32(bit32.band(t, 0xffffffff))
		return mixed
	end
	local parsed = tonumber(raw)
	if parsed ~= nil then
		return bit32.band(math.floor(parsed), 0xffffffff)
	end
	return hash32(raw)
end

local function resolveRuns(): number
	local env = (process :: any).env
	local raw = if type(env) == "table" then env.LUAUDOCS_PBT_RUNS else nil
	if type(raw) == "string" and raw ~= "" then
		local n = tonumber(raw)
		if n ~= nil and n >= 1 then
			return math.floor(n)
		end
	end
	return DEFAULT_RUNS
end

prop.baseSeed = resolveBaseSeed()
prop.defaultRuns = resolveRuns()

export type ChoiceStream = {
	choices: { number },
	used: number,
	drawBits: (self: ChoiceStream, bits: number) -> number,
	drawRange: (self: ChoiceStream, lo: number, hi: number) -> number,
	drawBool: (self: ChoiceStream, probTrue: number?) -> boolean,
	drawOneOf: <T>(self: ChoiceStream, items: { T }) -> T,
	drawString: (self: ChoiceStream, minLen: number, maxLen: number, alphabet: string?) -> string,
	drawIdent: (self: ChoiceStream, minLen: number?, maxLen: number?) -> string,
}

--- Creates a recording (when `rng` is given) or replaying (when `recorded` is given) choice stream.
function prop.newStream(rng: Rng?, recorded: { number }?): ChoiceStream
	local choices: { number } = if recorded ~= nil then recorded else {}
	local isReplay = recorded ~= nil
	local index = 0

	local function drawRaw(maxVal: number): number
		index += 1
		local v: number
		if isReplay then
			v = choices[index] or 0
			if v > maxVal then
				v = v % (maxVal + 1)
			elseif v < 0 then
				v = 0
			end
		else
			local r = (rng :: Rng):nextU32()
			v = if maxVal == 0xffffffff then r else r % (maxVal + 1)
			choices[index] = v
		end
		return v
	end

	local stream: ChoiceStream
	stream = {
		choices = choices,
		used = 0,
		drawBits = function(self: ChoiceStream, bits: number): number
			if bits <= 0 then
				return 0
			end
			local b = math.min(bits, 32)
			local mask = if b == 32 then 0xffffffff else bit32.lshift(1, b) - 1
			local v = drawRaw(mask)
			self.used = index
			return v
		end,
		drawRange = function(self: ChoiceStream, lo: number, hi: number): number
			if hi <= lo then
				return lo
			end
			local span = hi - lo
			local v = drawRaw(span)
			self.used = index
			return lo + v
		end,
		drawBool = function(self: ChoiceStream, probTrue: number?): boolean
			local p = probTrue or 0.5
			local thresh = math.floor(p * 1000)
			local v = drawRaw(999)
			self.used = index
			-- Small values map to false so zeroing choices shrinks toward simpler/shorter shapes.
			return v >= (1000 - thresh)
		end,
		drawOneOf = function<T>(self: ChoiceStream, items: { T }): T
			assert(#items > 0, "drawOneOf requires a non-empty list")
			local idx = self:drawRange(1, #items)
			return items[idx]
		end,
		drawString = function(self: ChoiceStream, minLen: number, maxLen: number, alphabet: string?): string
			local chars = alphabet or PRINTABLE
			local len = self:drawRange(minLen, maxLen)
			local out = table.create(len)
			local alphaLen = #chars
			for i = 1, len do
				local pos = self:drawRange(1, alphaLen)
				out[i] = string.sub(chars, pos, pos)
			end
			return table.concat(out)
		end,
		drawIdent = function(self: ChoiceStream, minLen: number?, maxLen: number?): string
			local lo = math.max(1, minLen or 1)
			local hi = math.max(lo, maxLen or 10)
			local len = self:drawRange(lo, hi)
			local out = table.create(len)
			local headPos = self:drawRange(1, #IDENT_HEAD)
			out[1] = string.sub(IDENT_HEAD, headPos, headPos)
			for i = 2, len do
				local pos = self:drawRange(1, #IDENT_TAIL)
				out[i] = string.sub(IDENT_TAIL, pos, pos)
			end
			return table.concat(out)
		end,
	}
	return stream
end

local function cloneSlice(src: { number }, count: number): { number }
	local out = table.create(count)
	for i = 1, count do
		out[i] = src[i]
	end
	return out
end

local function evaluate(
	gen: (ChoiceStream) -> any,
	predicate: (any) -> (boolean, string?),
	choices: { number }
): (boolean, any, string?, number)
	local stream = prop.newStream(nil, choices)
	local genOk, val = pcall(gen, stream)
	if not genOk then
		-- Generator errors are treated as failures so shrinking still runs cleanly.
		return false, nil, "generator threw: " .. tostring(val), stream.used
	end
	local predOk, passed, reason = pcall(predicate, val)
	if not predOk then
		return false, val, "threw: " .. tostring(passed), stream.used
	end
	if passed == false then
		return false, val, reason or "property returned false", stream.used
	end
	return true, val, nil, stream.used
end

--- Conjecture-lite choice-stream shrinker: deletes chunks, zeroes/halves choices,
--- and swaps adjacent out-of-order entries until reaching a local minimum or budget.
local function shrink(
	gen: (ChoiceStream) -> any,
	predicate: (any) -> (boolean, string?),
	initialChoices: { number },
	initialVal: any,
	initialReason: string?
): ({ number }, any, string?, number)
	local best = initialChoices
	local bestVal = initialVal
	local bestReason = initialReason
	local steps = 0
	local attempts = 0

	local function tryCandidate(cand: { number }): boolean
		if attempts >= MAX_SHRINK_ATTEMPTS then
			return false
		end
		attempts += 1
		local ok, val, reason, used = evaluate(gen, predicate, cand)
		if not ok then
			best = cloneSlice(cand, math.min(used, #cand))
			bestVal = val
			bestReason = reason
			steps += 1
			return true
		end
		return false
	end

	local improved = true
	while improved and attempts < MAX_SHRINK_ATTEMPTS do
		improved = false

		-- Pass 1: chunk deletion (powers of 2 down to 1).
		for _, chunk in { 8, 4, 2, 1 } do
			local i = 1
			while i + chunk - 1 <= #best and attempts < MAX_SHRINK_ATTEMPTS do
				local cand = table.create(#best - chunk)
				for j = 1, i - 1 do
					table.insert(cand, best[j])
				end
				for j = i + chunk, #best do
					table.insert(cand, best[j])
				end
				if tryCandidate(cand) then
					improved = true
				else
					i += chunk
				end
			end
		end

		-- Pass 2: zeroing and halving individual integer choices.
		local i = 1
		while i <= #best and attempts < MAX_SHRINK_ATTEMPTS do
			local cur = best[i]
			if cur > 0 then
				local candZero = cloneSlice(best, #best)
				candZero[i] = 0
				if tryCandidate(candZero) then
					improved = true
				elseif cur > 1 then
					local lo = 0
					local hi = cur
					while lo + 1 < hi and attempts < MAX_SHRINK_ATTEMPTS do
						local mid = math.floor((lo + hi) / 2)
						local candMid = cloneSlice(best, #best)
						candMid[i] = mid
						if tryCandidate(candMid) then
							improved = true
							hi = mid
						else
							lo = mid
						end
					end
				end
			end
			i += 1
		end

		-- Pass 3: adjacent swaps (bubble smaller choices earlier).
		local j = 1
		while j < #best and attempts < MAX_SHRINK_ATTEMPTS do
			if best[j] > best[j + 1] then
				local cand = cloneSlice(best, #best)
				cand[j], cand[j + 1] = cand[j + 1], cand[j]
				if tryCandidate(cand) then
					improved = true
				end
			end
			j += 1
		end
	end

	return best, bestVal, bestReason, steps
end

local function formatValue(val: any, depth: number?): string
	local d = depth or 0
	if type(val) == "string" then
		if #val > 240 then
			return string.format("%q...(%d bytes)", string.sub(val, 1, 240), #val)
		end
		return string.format("%q", val)
	end
	if type(val) ~= "table" then
		return tostring(val)
	end
	if d > 3 then
		return "{...}"
	end
	local parts = {}
	local keys = {}
	for k in val do
		table.insert(keys, k)
	end
	table.sort(keys, function(a, b)
		return tostring(a) < tostring(b)
	end)
	for idx, k in keys do
		if idx > 12 then
			table.insert(parts, "...")
			break
		end
		table.insert(parts, tostring(k) .. " = " .. formatValue(val[k], d + 1))
	end
	return "{ " .. table.concat(parts, ", ") .. " }"
end

export type ForAllOpts = {
	runs: number?,
	seed: number?,
	format: ((any) -> string)?,
}

--- Runs `predicate(gen(stream))` for `opts.runs` (default `LUAUDOCS_PBT_RUNS` or 60)
--- deterministic trials. Shrinks any counterexample before reporting to `harness`.
function prop.forAll(
	name: string,
	gen: (ChoiceStream) -> any,
	predicate: (any) -> (boolean, string?),
	opts: ForAllOpts?
): boolean
	local runs = if opts ~= nil and opts.runs ~= nil then opts.runs else prop.defaultRuns
	local base = if opts ~= nil and opts.seed ~= nil then opts.seed else prop.baseSeed
	local salt = hash32(name)
	local propSeed = bit32.bxor(base, salt)

	for runIndex = 1, runs do
		local runSeed = bit32.bxor(propSeed, mul32(runIndex, 0x9e3779b1))
		local rng = prop.newRng(runSeed)
		local stream = prop.newStream(rng, nil)
		local genOk, val = pcall(gen, stream)
		local failed = false
		local reason: string? = nil

		if not genOk then
			failed = true
			reason = "generator threw: " .. tostring(val)
			val = nil
		else
			local predOk, passed, predReason = pcall(predicate, val)
			if not predOk then
				failed = true
				reason = "threw: " .. tostring(passed)
			elseif passed == false then
				failed = true
				reason = predReason or "property returned false"
			end
		end

		if failed then
			local initialChoices = cloneSlice(stream.choices, stream.used)
			local _, minVal, minReason, shrinkSteps = shrink(gen, predicate, initialChoices, val, reason)
			local formatted = if opts ~= nil and opts.format ~= nil then opts.format(minVal) else formatValue(minVal)
			harness.failed += 1
			table.insert(
				harness.failures,
				string.format(
					"[%s] %s failed (seed=0x%08x, runIndex=%d, shrinkSteps=%d)\n    reason: %s\n    repro:  %s",
					harness.currentSuite,
					name,
					base,
					runIndex,
					shrinkSteps,
					tostring(minReason),
					formatted
				)
			)
			return false
		end
	end

	harness.passed += 1
	return true
end

return prop
