/* SPDX-License-Identifier: GPL-2.0 */
/*
 * scx_taskmgr.bpf.c — Project-built partial-switch sched_ext scheduler
 * Supports concurrent FIFO, SJF (EWMA + 250ms aging), Round Robin (5ms), and Idle
 * queues scoped by dedicated run cgroup membership.
 */

#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <scx/common.bpf.h>
#include "scx_common.h"

char _license[] SEC("license") = "GPL";

/* Global monotonic sequence and cross-policy dispatch rotation cursor */
private(SCX_TASKMGR) u64 global_seq = 1;
private(SCX_TASKMGR) u32 policy_rot_cursor = 0;

/* Exit info exported to userspace when scheduler detaches */
volatile u32 scx_detached = 0;
volatile s32 scx_exit_kind = 0;
char scx_exit_msg[128] = {0};

struct task_ctx {
    u64 cgroup_id;
    u32 policy_id;
    u32 initialized;
    u64 arrival_seq;
    u64 enqueued_at_ns;
    u64 last_run_start_ns;
    u64 est_burst_ns;
    u64 accum_burst_ns;
    u32 last_cpu;
    u32 runnable_reenq;
    u32 is_queued;
};

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 4096);
    __type(key, u64);
    __type(value, struct cgroup_policy_cfg);
} cgroup_policy_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 4096);
    __type(key, u64);
    __type(value, struct run_stats);
} run_stats_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_TASK_STORAGE);
    __uint(map_flags, BPF_F_NO_PREALLOC);
    __type(key, int);
    __type(value, struct task_ctx);
} task_ctx_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_ARRAY);
    __uint(max_entries, MAX_CPUS);
    __type(key, u32);
    __type(value, u32);
} cpu_idle_running_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 256 * 1024);
} scx_events_rb SEC(".maps");

static __always_inline void emit_event(
    u64 cgroup_id,
    u32 pid,
    u32 cpu,
    u32 prev_cpu,
    u32 policy_id,
    u32 event_type,
    u64 value1,
    u64 value2
) {
    struct scx_telemetry_event *evt = bpf_ringbuf_reserve(&scx_events_rb, sizeof(*evt), 0);
    if (!evt) {
        struct run_stats *st = bpf_map_lookup_elem(&run_stats_map, &cgroup_id);
        if (st) {
            __sync_fetch_and_add(&st->dropped_events, 1);
        }
        return;
    }
    evt->timestamp_ns = bpf_ktime_get_ns();
    evt->cgroup_id = cgroup_id;
    evt->pid = pid;
    evt->cpu = cpu;
    evt->prev_cpu = prev_cpu;
    evt->policy_id = policy_id;
    evt->event_type = event_type;
    evt->reserved = 0;
    evt->value1 = value1;
    evt->value2 = value2;
    bpf_ringbuf_submit(evt, 0);
}

static __always_inline struct task_ctx *get_or_init_task_ctx(struct task_struct *p) {
    struct task_ctx *tctx = bpf_task_storage_get(&task_ctx_map, p, 0, BPF_LOCAL_STORAGE_GET_F_CREATE);
    if (!tctx) {
        return NULL;
    }
    if (!tctx->initialized) {
        struct cgroup *cgrp = scx_bpf_task_cgroup(p);
        u64 cgid = 0;
        u32 pol = POLICY_RR;
        if (cgrp) {
            cgid = cgrp->kn->id;
            bpf_cgroup_release(cgrp);
        }
        struct cgroup_policy_cfg *cfg = bpf_map_lookup_elem(&cgroup_policy_map, &cgid);
        if (cfg && cfg->active) {
            pol = cfg->policy_id;
        }
        tctx->cgroup_id = cgid;
        tctx->policy_id = pol;
        tctx->est_burst_ns = SJF_INIT_BURST_NS;
        tctx->accum_burst_ns = 0;
        tctx->arrival_seq = __sync_fetch_and_add(&global_seq, 1);
        tctx->last_cpu = scx_bpf_task_cpu(p);
        tctx->initialized = 1;
    }
    return tctx;
}

static __always_inline void kick_idle_cpu_for_task(struct task_struct *p) {
    u32 nr_cpus = scx_bpf_nr_cpu_ids();
    u32 cpu;
    if (nr_cpus > MAX_CPUS) {
        nr_cpus = MAX_CPUS;
    }
    bpf_for(cpu, 0, nr_cpus) {
        if (!bpf_cpumask_test_cpu(cpu, p->cpus_ptr)) {
            continue;
        }
        u32 *is_idle = bpf_map_lookup_elem(&cpu_idle_running_map, &cpu);
        if (is_idle && *is_idle) {
            scx_bpf_kick_cpu(cpu, SCX_KICK_PREEMPT);
            break;
        }
    }
}

s32 BPF_STRUCT_OPS(taskmgr_select_cpu, struct task_struct *p, s32 prev_cpu, u64 wake_flags) {
    bool is_idle = false;
    s32 cpu = scx_bpf_select_cpu_dfl(p, prev_cpu, wake_flags, &is_idle);
    struct task_ctx *tctx = get_or_init_task_ctx(p);
    if (tctx && tctx->policy_id != POLICY_IDLE && !is_idle) {
        kick_idle_cpu_for_task(p);
    }
    return cpu;
}

void BPF_STRUCT_OPS(taskmgr_enqueue, struct task_struct *p, u64 enq_flags) {
    struct task_ctx *tctx = get_or_init_task_ctx(p);
    if (!tctx) {
        scx_bpf_dsq_insert(p, SCX_DSQ_GLOBAL, RR_SLICE_NS, enq_flags);
        return;
    }

    u64 now = bpf_ktime_get_ns();
    struct run_stats *st = bpf_map_lookup_elem(&run_stats_map, &tctx->cgroup_id);

    /*
     * Distinguish fresh wakeup (after blocking/quiescent) vs slice-expiry re-enqueue.
     * FIFO preserves arrival_seq on slice expiry so the task stays ahead of later FIFO arrivals,
     * while a blocked task gets a new tail arrival_seq when it wakes up.
     */
    bool is_wakeup = (enq_flags & SCX_ENQ_WAKEUP) != 0;
    if (is_wakeup || !tctx->runnable_reenq) {
        tctx->arrival_seq = __sync_fetch_and_add(&global_seq, 1);
        if (st && is_wakeup) {
            __sync_fetch_and_add(&st->wakeups, 1);
            emit_event(tctx->cgroup_id, p->pid, scx_bpf_task_cpu(p), tctx->last_cpu,
                       tctx->policy_id, EVT_WAKEUP, now, 0);
        }
    }
    tctx->runnable_reenq = 0;
    tctx->enqueued_at_ns = now;
    tctx->is_queued = 1;
    if (st) {
        __sync_fetch_and_add(&st->active_queued, 1);
    }

    if (tctx->policy_id == POLICY_FIFO) {
        scx_bpf_dsq_insert_vtime(p, FIFO_DSQ_ID, FIFO_SLICE_NS, tctx->arrival_seq, enq_flags);
        kick_idle_cpu_for_task(p);
    } else if (tctx->policy_id == POLICY_SJF) {
        scx_bpf_dsq_insert_vtime(p, SJF_DSQ_ID, SJF_MAX_SLICE_NS, tctx->est_burst_ns, enq_flags);
        kick_idle_cpu_for_task(p);
    } else if (tctx->policy_id == POLICY_RR) {
        scx_bpf_dsq_insert(p, RR_DSQ_ID, RR_SLICE_NS, enq_flags);
        kick_idle_cpu_for_task(p);
    } else {
        scx_bpf_dsq_insert(p, IDLE_DSQ_ID, IDLE_SLICE_NS, enq_flags);
    }
}

static __always_inline bool dispatch_first_eligible_from_dsq(s32 cpu, u64 dsq_id, u32 *ev_type_out) {
    struct task_struct *p;
    bpf_for_each(scx_dsq, p, dsq_id, 0) {
        if (!bpf_cpumask_test_cpu(cpu, p->cpus_ptr)) {
            continue;
        }
        if (scx_bpf_dsq_move(BPF_FOR_EACH_ITER, p, SCX_DSQ_LOCAL, 0)) {
            if (ev_type_out) {
                *ev_type_out = (dsq_id == IDLE_DSQ_ID) ? EVT_IDLE_DISPATCH : EVT_DISPATCH;
            }
            return true;
        }
    }
    return false;
}

static __always_inline bool dispatch_sjf_eligible(s32 cpu) {
    u64 now = bpf_ktime_get_ns();
    struct task_struct *p;
    struct task_struct *aged_oldest = NULL;
    u64 oldest_seq = ~0ULL;

    /* Aging pass: pick oldest eligible task if any has waited >= 250 ms */
    bpf_for_each(scx_dsq, p, SJF_DSQ_ID, 0) {
        if (!bpf_cpumask_test_cpu(cpu, p->cpus_ptr)) {
            continue;
        }
        struct task_ctx *tctx = bpf_task_storage_get(&task_ctx_map, p, 0, 0);
        if (!tctx) {
            continue;
        }
        if (now > tctx->enqueued_at_ns && (now - tctx->enqueued_at_ns) >= SJF_AGING_WAIT_NS) {
            if (tctx->arrival_seq < oldest_seq) {
                oldest_seq = tctx->arrival_seq;
                aged_oldest = p;
            }
        }
    }

    if (aged_oldest) {
        /* Second pass on SJF_DSQ to move the aged task safely via iterator */
        bpf_for_each(scx_dsq, p, SJF_DSQ_ID, 0) {
            if (p == aged_oldest && bpf_cpumask_test_cpu(cpu, p->cpus_ptr)) {
                struct task_ctx *tctx = bpf_task_storage_get(&task_ctx_map, p, 0, 0);
                if (scx_bpf_dsq_move(BPF_FOR_EACH_ITER, p, SCX_DSQ_LOCAL, 0)) {
                    if (tctx) {
                        u64 waited = now > tctx->enqueued_at_ns ? (now - tctx->enqueued_at_ns) : 0;
                        emit_event(tctx->cgroup_id, p->pid, (u32)cpu, tctx->last_cpu,
                                   POLICY_SJF, EVT_AGING_BOOST, waited, tctx->est_burst_ns);
                    }
                    return true;
                }
            }
        }
    }

    /* Normal SJF pass: SJF_DSQ is vtime-ordered by est_burst_ns; pick first eligible */
    return dispatch_first_eligible_from_dsq(cpu, SJF_DSQ_ID, NULL);
}

void BPF_STRUCT_OPS(taskmgr_dispatch, s32 cpu, struct task_struct *prev) {
    u32 start = __sync_fetch_and_add(&policy_rot_cursor, 1) % 3;
    u32 i;

    /* Rotate across FIFO, SJF, and RR foreground queues */
    bpf_for(i, 0, 3) {
        u32 slot = (start + i) % 3;
        if (slot == 0) {
            if (dispatch_first_eligible_from_dsq(cpu, FIFO_DSQ_ID, NULL)) {
                return;
            }
        } else if (slot == 1) {
            if (dispatch_sjf_eligible(cpu)) {
                return;
            }
        } else {
            if (dispatch_first_eligible_from_dsq(cpu, RR_DSQ_ID, NULL)) {
                return;
            }
        }
    }

    /* Only dispatch Idle if no foreground custom work could run on this CPU */
    dispatch_first_eligible_from_dsq(cpu, IDLE_DSQ_ID, NULL);
}

void BPF_STRUCT_OPS(taskmgr_running, struct task_struct *p) {
    struct task_ctx *tctx = get_or_init_task_ctx(p);
    if (!tctx) {
        return;
    }

    u64 now = bpf_ktime_get_ns();
    u32 cpu = (u32)scx_bpf_task_cpu(p);
    tctx->last_run_start_ns = now;
    if (tctx->is_queued) {
        tctx->is_queued = 0;
    }

    u32 idle_flag = (tctx->policy_id == POLICY_IDLE) ? 1 : 0;
    bpf_map_update_elem(&cpu_idle_running_map, &cpu, &idle_flag, BPF_ANY);

    struct run_stats *st = bpf_map_lookup_elem(&run_stats_map, &tctx->cgroup_id);
    if (st) {
        if (st->active_queued > 0) {
            __sync_fetch_and_sub(&st->active_queued, 1);
        }
        if (now > tctx->enqueued_at_ns && tctx->enqueued_at_ns > 0) {
            __sync_fetch_and_add(&st->wait_time_ns, now - tctx->enqueued_at_ns);
        }
        __sync_fetch_and_add(&st->dispatches, 1);
        if (tctx->last_cpu != cpu) {
            __sync_fetch_and_add(&st->migrations, 1);
            emit_event(tctx->cgroup_id, p->pid, cpu, tctx->last_cpu,
                       tctx->policy_id, EVT_MIGRATION, tctx->last_cpu, cpu);
        }
        st->last_cpu = cpu;
    }

    u32 ev_type = (tctx->policy_id == POLICY_IDLE) ? EVT_IDLE_DISPATCH : EVT_DISPATCH;
    emit_event(tctx->cgroup_id, p->pid, cpu, tctx->last_cpu, tctx->policy_id,
               ev_type, tctx->est_burst_ns, p->scx.slice);
    tctx->last_cpu = cpu;
}

void BPF_STRUCT_OPS(taskmgr_stopping, struct task_struct *p, bool runnable) {
    struct task_ctx *tctx = bpf_task_storage_get(&task_ctx_map, p, 0, 0);
    if (!tctx) {
        return;
    }

    u64 now = bpf_ktime_get_ns();
    u32 cpu = (u32)scx_bpf_task_cpu(p);
    u32 zero = 0;
    bpf_map_update_elem(&cpu_idle_running_map, &cpu, &zero, BPF_ANY);

    u64 delta = (now > tctx->last_run_start_ns && tctx->last_run_start_ns > 0)
        ? (now - tctx->last_run_start_ns)
        : 0;

    struct run_stats *st = bpf_map_lookup_elem(&run_stats_map, &tctx->cgroup_id);
    if (st && delta > 0) {
        __sync_fetch_and_add(&st->cpu_time_ns, delta);
    }

    tctx->accum_burst_ns += delta;

    if (runnable) {
        tctx->runnable_reenq = 1;
        if (p->scx.slice == 0) {
            if (tctx->policy_id == POLICY_RR || tctx->policy_id == POLICY_FIFO) {
                emit_event(tctx->cgroup_id, p->pid, cpu, cpu,
                           tctx->policy_id, EVT_SLICE_EXPIRED, delta, tctx->arrival_seq);
            } else if (tctx->policy_id == POLICY_IDLE) {
                emit_event(tctx->cgroup_id, p->pid, cpu, cpu,
                           POLICY_IDLE, EVT_IDLE_YIELD, delta, 0);
            }
        }
    } else {
        /* Task blocked or yielded: commit accumulated CPU burst to SJF EWMA */
        if (tctx->policy_id == POLICY_SJF && tctx->accum_burst_ns > 0) {
            u64 prev_est = tctx->est_burst_ns;
            u64 measured = tctx->accum_burst_ns;
            u64 next_est = (prev_est + measured) / 2ULL;
            if (next_est < 100000ULL) {
                next_est = 100000ULL;
            }
            tctx->est_burst_ns = next_est;
            tctx->accum_burst_ns = 0;
            if (st) {
                st->last_est_burst_ns = next_est;
            }
            emit_event(tctx->cgroup_id, p->pid, cpu, cpu,
                       POLICY_SJF, EVT_SJF_UPDATE, prev_est, next_est);
        } else {
            tctx->accum_burst_ns = 0;
        }
    }
}

void BPF_STRUCT_OPS(taskmgr_enable, struct task_struct *p) {
    get_or_init_task_ctx(p);
}

void BPF_STRUCT_OPS(taskmgr_exit_task, struct task_struct *p, struct scx_exit_task_args *args) {
    struct task_ctx *tctx = bpf_task_storage_get(&task_ctx_map, p, 0, 0);
    if (tctx && tctx->policy_id == POLICY_SJF && tctx->accum_burst_ns > 0) {
        u64 next_est = (tctx->est_burst_ns + tctx->accum_burst_ns) / 2ULL;
        struct run_stats *st = bpf_map_lookup_elem(&run_stats_map, &tctx->cgroup_id);
        if (st) {
            st->last_est_burst_ns = next_est;
        }
    }
}

s32 BPF_STRUCT_OPS(taskmgr_cgroup_init, struct cgroup *cgrp, struct scx_cgroup_init_args *args) {
    return 0;
}

void BPF_STRUCT_OPS(taskmgr_cgroup_exit, struct cgroup *cgrp) {
    u64 cgid = cgrp->kn->id;
    struct cgroup_policy_cfg *cfg = bpf_map_lookup_elem(&cgroup_policy_map, &cgid);
    if (cfg) {
        cfg->active = 0;
    }
}

s32 BPF_STRUCT_OPS_SLEEPABLE(taskmgr_init) {
    s32 ret = scx_bpf_create_dsq(FIFO_DSQ_ID, -1);
    if (ret) return ret;
    ret = scx_bpf_create_dsq(SJF_DSQ_ID, -1);
    if (ret) return ret;
    ret = scx_bpf_create_dsq(RR_DSQ_ID, -1);
    if (ret) return ret;
    return scx_bpf_create_dsq(IDLE_DSQ_ID, -1);
}

void BPF_STRUCT_OPS(taskmgr_exit, struct scx_exit_info *ei) {
    scx_detached = 1;
    scx_exit_kind = ei->kind;
    bpf_probe_read_kernel_str(scx_exit_msg, sizeof(scx_exit_msg), ei->msg);
    emit_event(0, 0, 0, 0, 0, EVT_SCHED_LOST, (u64)ei->kind, 0);
}

SCX_OPS_DEFINE(taskmgr_ops,
               .select_cpu  = (void *)taskmgr_select_cpu,
               .enqueue     = (void *)taskmgr_enqueue,
               .dispatch    = (void *)taskmgr_dispatch,
               .running     = (void *)taskmgr_running,
               .stopping    = (void *)taskmgr_stopping,
               .enable      = (void *)taskmgr_enable,
               .exit_task   = (void *)taskmgr_exit_task,
               .cgroup_init = (void *)taskmgr_cgroup_init,
               .cgroup_exit = (void *)taskmgr_cgroup_exit,
               .init        = (void *)taskmgr_init,
               .exit        = (void *)taskmgr_exit,
               .flags       = SCX_OPS_SWITCH_PARTIAL,
               .name        = "taskmgr");
