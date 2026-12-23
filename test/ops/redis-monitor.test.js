import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const script = readFileSync(new URL('../../ops/redis/scripts/monitor-replica.sh', import.meta.url), 'utf8')
const start = script.indexOf('redis_cli=(')
assert.ok(start > 0)

// Run only the monitor body. No privilege, credential file, live Redis or disk check.
const mocks = `set -euo pipefail
exec 3>&2 4<<<"$PHASES" 5<<<"$STATES"
df() { printf 'Avail\\n%s\\n' "$FREE"; }
redis-cli() {
  case "$*" in
    *"INFO replication")
      read -r state <&5 || state=$STATE
      if [[ "$MODE" == replica ]]; then
        printf 'role:slave\\nmaster_link_status:up\\nmaster_last_io_seconds_ago:1\\nslave_read_only:1\\nmaster_sync_in_progress:0\\nslave_repl_offset:42\\n'
        return
      fi
      echo 'role:master'
      echo 'master_repl_offset:2000000'
      echo "connected_slaves:$COUNT"
      echo "slave0:ip=replica.test,port=6379,state=\${state:-$STATE},offset=$OFFSET,lag=$LAG"
      if [[ "$COUNT" == 2 ]]; then
        echo 'slave1:ip=next.test,port=6379,state=online,offset=2000000,lag=1'
      fi
      ;;
    *"INFO persistence") printf 'aof_last_bgrewrite_status:%s\\nrdb_last_bgsave_status:ok\\n' "$AOF" ;;
    *"INFO memory") echo used_memory:1024 ;;
    *) return 1 ;;
  esac
}
timeout() {
  echo "probe $1" >&3
  [[ "$1" == 3s && "$*" == *"CONFIG GET replica-read-only" ]] || return 2
  if [[ "$*" == *"next.test"* ]]; then printf 'replica-read-only\\nno\\n'; return; fi
  read -r phase <&4 || phase=$MODE
  case "\${phase:-$MODE}" in
    timeout) return 124 ;;
    error) return 1 ;;
    bad) printf 'unexpected\\nyes\\n'; return ;;
  esac
  printf 'replica-read-only\\n%s\\n' "$VALUE"
}
`

function run(options = {}) {
	const result = spawnSync('bash', ['-c', mocks + script.slice(start)], {
		encoding: 'utf8',
		timeout: 4000,
		env: {
			PATH: '/usr/bin:/bin', PHASES: '', STATES: '', FREE: '9000000000',
			MODE: 'primary', VALUE: 'yes', COUNT: '1', STATE: 'online', LAG: '1', OFFSET: '1999999', AOF: 'ok',
			...options
		}
	})
	assert.ifError(result.error)
	return {
		status: result.status,
		calls: result.stderr.match(/^probe /gm)?.length ?? 0,
		output: result.stdout,
		error: result.stderr
	}
}

test('accepts actual Redis read-only responses and the local replica path', () => {
	for (const options of [{}, { VALUE: '1' }, { MODE: 'replica' }]) {
		const result = run(options)
		assert.equal(result.status, 0, result.error)
		assert.equal(result.calls, options.MODE === 'replica' ? 0 : 1)
		assert.equal(JSON.parse(result.output).event, 'redis_replication_health')
	}
})

test('only exhausted read-only timeouts use the dedicated exit status', () => {
	const result = run({ MODE: 'timeout' })
	assert.equal(result.status, 124)
	assert.equal(result.calls, 3)
	assert.equal(result.output, '')
	assert.doesNotMatch(result.error, /replica\.test/)
	for (const options of [{ VALUE: 'no' }, { MODE: 'bad' }, { MODE: 'error' }]) {
		const failure = run(options)
		assert.equal(failure.status, 1)
		assert.equal(failure.calls, 1)
	}
})

test('failed local replication checks take precedence over network timeouts', () => {
	for (const options of [{ COUNT: '0' }, { STATE: 'wait_bgsave' }, { LAG: '31' },
		{ OFFSET: '951423' }, { OFFSET: '2000001' }, { AOF: 'err' }]) {
		const result = run({ MODE: 'timeout', ...options })
		assert.equal(result.status, 1, JSON.stringify(options))
		assert.equal(result.calls, 0)
	}
	assert.equal(run({ COUNT: '2', MODE: 'timeout' }).status, 1)
	assert.equal(run({ MODE: 'replica', FREE: '1000' }).status, 1)
	assert.equal(run({ FREE: 'unknown' }).status, 1)
})

test('retry can prove read-only but cannot hide a topology change', () => {
	const options = { PHASES: 'timeout\ntimeout\nsuccess' }
	const result = run(options)
	assert.equal(result.status, 0, result.error)
	assert.equal(result.calls, 3)
	for (const params of [options, { MODE: 'timeout' }]) {
		const failed = run({ ...params, STATES: 'online\nwait_bgsave' })
		assert.equal(failed.status, 1)
		assert.equal(failed.output, '')
	}
})
