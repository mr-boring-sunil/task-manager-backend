CC := gcc
CLANG := clang
BPFTOOL := bpftool
ARCH := $(shell uname -m | sed 's/x86_64/x86/' | sed 's/aarch64/arm64/' | sed 's/armv7l/arm/')

BPF_CFLAGS := -g -O2 -target bpf -D__TARGET_ARCH_$(ARCH) -D__VMLINUX_H__ -I. -I/usr/include
CFLAGS := -O2 -Wall -Wextra -D_GNU_SOURCE -I.
LDFLAGS := -lbpf -lelf -lz -lpthread

VMLINUX_BTF := /sys/kernel/btf/vmlinux

.PHONY: all bpf daemon clean

all: daemon bpf

daemon: taskmgr-scxd

taskmgr-scxd: taskmgr-scxd.c scx_common.h
	$(CC) $(CFLAGS) -o $@ taskmgr-scxd.c $(LDFLAGS)

vmlinux.h:
	@if [ -r "$(VMLINUX_BTF)" ]; then \
		$(BPFTOOL) btf dump file $(VMLINUX_BTF) format c > $@; \
	else \
		echo "Warning: $(VMLINUX_BTF) not found; skipping vmlinux.h generation"; \
		exit 1; \
	fi

bpf:
	@if [ -r "$(VMLINUX_BTF)" ] && command -v $(CLANG) >/dev/null 2>&1 && command -v $(BPFTOOL) >/dev/null 2>&1; then \
		$(MAKE) vmlinux.h && \
		$(CLANG) $(BPF_CFLAGS) -c tp_taskmgr.bpf.c -o tp_taskmgr.bpf.o && \
		if [ -d /sys/kernel/sched_ext ]; then \
			$(CLANG) $(BPF_CFLAGS) -c scx_taskmgr.bpf.c -o scx_taskmgr.bpf.o || echo "Warning: scx_taskmgr.bpf.c build skipped (headers/kernel)"; \
		else \
			echo "Notice: /sys/kernel/sched_ext absent; skipping scx_taskmgr.bpf.o"; \
		fi; \
	else \
		echo "Notice: BTF/clang/bpftool unavailable; built taskmgr-scxd without BPF objects"; \
	fi

clean:
	rm -f taskmgr-scxd scx_taskmgr.bpf.o tp_taskmgr.bpf.o vmlinux.h
