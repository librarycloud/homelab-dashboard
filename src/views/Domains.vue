<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, nextTick, watch } from "vue";
import { Link, Refresh, EditPen, Delete, Plus, InfoFilled, Connection, Setting, Search, Operation } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import "element-plus/es/components/message/style/css";
import "element-plus/es/components/message-box/style/css";
import Sortable from "sortablejs";
import { useDomainsStore } from "../stores/domains";

const domainsStore = useDomainsStore();

const domains = computed(() => domainsStore.domains);
const loading = computed(() => domainsStore.loading);
const saving = ref(false);
const dialogOpen = ref(false);
const editingId = ref(null);
const search = ref("");
const categoryFilter = ref("all");
const refreshingIds = ref(new Set());
const sortState = ref({ prop: null, order: null });
let sortableInstance = null;
let delayedRefreshTimer = null;

const categoryOptions = computed(() => {
  const cats = new Set(domains.value.map(d => d.category).filter(Boolean));
  return Array.from(cats);
});

watch(categoryOptions, (cats) => {
  if (categoryFilter.value !== "all" && !cats.includes(categoryFilter.value)) {
    categoryFilter.value = "all";
  }
});

const canDrag = computed(() => !search.value.trim() && categoryFilter.value === "all" && !sortState.value.order);

watch(canDrag, (enabled) => {
  if (sortableInstance) {
    sortableInstance.option("disabled", !enabled);
  }
});

const dictDialogOpen = ref(false);
const dictSaving = ref(false);
const dictForm = reactive({ registrars: [], dnsProviders: [] });

async function openDict() {
  await domainsStore.fetchDict();

  const mapKeywords = (list) => JSON.parse(JSON.stringify(list || [])).map(item => ({
    ...item,
    keywords: Array.isArray(item.keywords) ? item.keywords.join(', ') : (item.keywords || '')
  }));

  dictForm.registrars = mapKeywords(domainsStore.dict.registrars);
  dictForm.dnsProviders = mapKeywords(domainsStore.dict.dnsProviders);
  dictDialogOpen.value = true;
}

async function saveDict() {
  const normalize = (list, label) => {
    const result = [];
    for (const item of list) {
      const keywords = Array.isArray(item.keywords)
        ? item.keywords.map(s => String(s || '').trim()).filter(Boolean)
        : String(item.keywords || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const url = String(item.url || '').trim();
      if (!keywords.length && !url) continue;
      if (!keywords.length || !url) {
        throw new Error(`${label}规则中存在关键字或控制台链接未填写的条目`);
      }
      result.push({ keywords, url });
    }
    return result;
  };

  dictSaving.value = true;
  try {
    const registrars = normalize(dictForm.registrars, "注册商");
    const dnsProviders = normalize(dictForm.dnsProviders, "DNS 托管商");
    await domainsStore.saveDict({ registrars, dnsProviders });
    ElMessage.success("匹配字典已保存");
    dictDialogOpen.value = false;
  } catch (error) {
    ElMessage.error(error.message || "保存失败");
  } finally {
    dictSaving.value = false;
  }
}

const categoryDialogOpen = ref(false);

async function promptRenameCategory(oldName) {
  try {
    const { value: newName } = await ElMessageBox.prompt('请输入新的分类名称', '重命名分类', {
      inputValue: oldName,
      inputValidator: (val) => {
        if (!val || !val.trim()) return '分类名不能为空';
        if (val.trim().length > 50) return '分类名不能超过 50 个字符';
        if (categoryOptions.value.includes(val.trim()) && val.trim() !== oldName) return '分类名已存在';
        return true;
      }
    });
    const finalName = newName.trim();
    if (finalName === oldName) return;
    await domainsStore.renameCategory(oldName, finalName);
    if (categoryFilter.value === oldName) categoryFilter.value = finalName;
    ElMessage.success('分类已重命名');
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') {
      ElMessage.error(error?.message || '重命名失败');
    }
  }
}

async function promptDeleteCategory(name) {
  try {
    await ElMessageBox.confirm(`确定删除分类“${name}”吗？这会将该分类下所有域名的分类置空，但不会删除域名本身。`, '删除分类', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    });
    await domainsStore.deleteCategory(name);
    if (categoryFilter.value === name) categoryFilter.value = 'all';
    ElMessage.success('分类已删除');
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') {
      ElMessage.error(error?.message || '删除分类失败');
    }
  }
}

const emptyForm = () => ({
  domain_name: "",
  category: "",
  expiration_date: null,
  registrar_name: "",
  registrar_url: "",
  dns_provider_name: "",
  dns_provider_url: "",
  notes: "",
  auto_update: 1
});

const form = reactive(emptyForm());
const tableRef = ref(null);

function resetForm(domain = null) {
  const defaults = emptyForm();
  if (!domain) {
    Object.assign(form, defaults);
    return;
  }
  Object.assign(form, {
    domain_name: domain.domain_name || "",
    category: domain.category || "",
    expiration_date: domain.expiration_date || null,
    registrar_name: domain.registrar_name || "",
    registrar_url: domain.registrar_url || "",
    dns_provider_name: domain.dns_provider_name || "",
    dns_provider_url: domain.dns_provider_url || "",
    notes: domain.notes || "",
    auto_update: domain.auto_update ? 1 : 0
  });
}

const filteredDomains = computed(() => {
  return domains.value.filter((d) => {
    const term = search.value.trim().toLowerCase();
    const matchSearch = !term || d.domain_name.toLowerCase().includes(term) || (d.notes && d.notes.toLowerCase().includes(term));
    const matchCat = categoryFilter.value === 'all' || d.category === categoryFilter.value;
    return matchSearch && matchCat;
  });
});

onMounted(async () => {
  await domainsStore.fetchDomains();
  initSortable();
});

onBeforeUnmount(() => {
  if (sortableInstance) {
    sortableInstance.destroy();
    sortableInstance = null;
  }
  if (delayedRefreshTimer) {
    clearTimeout(delayedRefreshTimer);
    delayedRefreshTimer = null;
  }
});

function handleSortChange({ prop, order }) {
  sortState.value = { prop: prop || null, order: order || null };
}

function initSortable() {
  nextTick(() => {
    const el = document.querySelector('.domains-table .el-table__body-wrapper tbody');
    if (!el) return;
    if (sortableInstance) {
      sortableInstance.destroy();
    }
    sortableInstance = Sortable.create(el, {
      handle: '.drag-handle',
      animation: 150,
      disabled: !canDrag.value,
      onEnd: async ({ newIndex, oldIndex }) => {
        if (newIndex === oldIndex) return;

        const rowElements = Array.from(el.querySelectorAll('tr.el-table__row'));
        const newOrderIds = rowElements.map(row => {
          const idSpan = row.querySelector('.row-id');
          return idSpan ? Number(idSpan.textContent) : null;
        }).filter(id => id !== null);

        if (!canDrag.value || newOrderIds.length !== domains.value.length) {
          ElMessage.warning('搜索、筛选或排序状态下无法进行拖拽排序。');
          await domainsStore.fetchDomains();
          return;
        }

        try {
          await domainsStore.reorderDomains(newOrderIds);
        } catch (error) {
          ElMessage.error("排序保存失败: " + (error.message || "未知错误"));
          await domainsStore.fetchDomains();
        }
      }
    });
  });
}

function openAdd() {
  editingId.value = null;
  resetForm();
  dialogOpen.value = true;
}

function openEdit(domain) {
  editingId.value = domain.id;
  resetForm(domain);
  dialogOpen.value = true;
}

async function save() {
  const normalizedDomain = form.domain_name
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, "")
    .split(/[/?#]/)[0]
    .split(":")[0]
    .replace(/\.+$/, "")
    .trim();

  if (!normalizedDomain || !normalizedDomain.includes(".")) {
    ElMessage.error("请输入有效的域名（例如 example.com）");
    return;
  }

  const payload = {
    domain_name: normalizedDomain,
    category: form.category || "",
    expiration_date: form.expiration_date || null,
    registrar_name: form.registrar_name || "",
    registrar_url: form.registrar_url || "",
    dns_provider_name: form.dns_provider_name || "",
    dns_provider_url: form.dns_provider_url || "",
    notes: form.notes || "",
    auto_update: form.auto_update ? 1 : 0
  };

  saving.value = true;
  try {
    if (editingId.value) {
      await domainsStore.updateDomain(editingId.value, payload);
      ElMessage.success("域名已更新");
    } else {
      const created = await domainsStore.addDomain(payload);
      if (created.auto_update && !created.last_check_at) {
        ElMessage.success("域名已添加，正在后台获取 WHOIS 信息");
        if (delayedRefreshTimer) clearTimeout(delayedRefreshTimer);
        delayedRefreshTimer = setTimeout(() => {
          void domainsStore.fetchDomains();
        }, 5000);
      } else {
        ElMessage.success("域名已添加");
      }
    }
    dialogOpen.value = false;
  } catch (error) {
    ElMessage.error(error.message || "保存失败");
  } finally {
    saving.value = false;
  }
}

async function refresh(domain) {
  if (refreshingIds.value.has(domain.id)) return;
  const next = new Set(refreshingIds.value);
  next.add(domain.id);
  refreshingIds.value = next;
  try {
    await domainsStore.refreshDomain(domain.id);
    ElMessage.success(`域名 ${domain.domain_name} 信息已刷新`);
  } catch (error) {
    ElMessage.error(error.message || "刷新失败");
  } finally {
    const done = new Set(refreshingIds.value);
    done.delete(domain.id);
    refreshingIds.value = done;
  }
}

function remove(domain) {
  ElMessageBox.confirm(`确定要删除域名 "${domain.domain_name}" 吗？`, "删除确认", {
    type: "warning",
    confirmButtonText: "删除",
    cancelButtonText: "取消",
    confirmButtonClass: "el-button--danger"
  }).then(async () => {
    try {
      await domainsStore.deleteDomain(domain.id);
      ElMessage.success("已删除");
    } catch (error) {
      ElMessage.error(error.message || "删除失败");
    }
  }).catch(() => {});
}

function formatExpirationDate(dateStr) {
  if (!dateStr) return "-";
  const d = new Date(dateStr);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleDateString("zh-CN");
}

function expiryBadge(dateStr) {
  if (!dateStr) return null;
  const target = new Date(dateStr).getTime();
  if (Number.isNaN(target)) return null;
  const days = Math.ceil((target - Date.now()) / (1000 * 60 * 60 * 24));
  if (days < 0) return { text: `已过期 ${Math.abs(days)} 天`, type: "danger" };
  if (days === 0) return { text: "今日到期", type: "danger" };
  if (days < 30) return { text: `剩 ${days} 天`, type: "danger" };
  if (days < 60) return { text: `剩 ${days} 天`, type: "warning" };
  return { text: `剩 ${days} 天`, type: "success" };
}

function safeHref(rawUrl) {
  if (!rawUrl) return "";
  const trimmed = String(rawUrl).trim();
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}
</script>

<template>
  <div class="page-container">
    <header class="page-header">
      <div class="header-content">
        <h1>域名管理</h1>
        <p class="subtitle">管理您的域名资产与到期时间</p>
      </div>
      <div class="header-actions">
        <el-input v-model="search" placeholder="搜索域名..." :prefix-icon="Search" clearable style="width: 200px" />
        <el-select v-model="categoryFilter" popper-class="homelab-select-popper" placeholder="分类筛选" style="width: 150px;">
          <el-option label="全部分类" value="all" />
          <el-option v-for="cat in categoryOptions" :key="cat" :label="cat" :value="cat" />
        </el-select>
        <el-button @click="categoryDialogOpen = true">管理分类</el-button>
        <el-button :icon="Setting" @click="openDict">自动匹配字典</el-button>
        <el-button type="primary" :icon="Plus" @click="openAdd">添加域名</el-button>
      </div>
    </header>

    <div class="domains-content" v-loading="loading">
      <el-table :data="filteredDomains" class="service-table domains-table" row-key="id" ref="tableRef" @sort-change="handleSortChange">
        <el-table-column width="50" align="center">
          <template #default="{ row }">
            <span style="display: none" class="row-id">{{ row.id }}</span>
            <el-icon
              :class="['drag-handle', { disabled: !canDrag }]"
              :title="canDrag ? '拖拽排序' : '搜索、筛选或排序状态下禁用拖拽'"
              style="font-size: 18px;"
            ><Operation /></el-icon>
          </template>
        </el-table-column>
        <el-table-column prop="domain_name" label="域名" min-width="150" />
        <el-table-column prop="category" label="分类" width="120">
          <template #default="{ row }">
            <el-tag v-if="row.category" size="small" effect="dark">{{ row.category }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="expiration_date" label="到期时间" sortable min-width="180">
          <template #default="{ row }">
            <template v-if="row.expiration_date && expiryBadge(row.expiration_date)">
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <span>{{ formatExpirationDate(row.expiration_date) }}</span>
                <el-tag
                  size="small"
                  effect="dark"
                  :type="expiryBadge(row.expiration_date).type">
                  {{ expiryBadge(row.expiration_date).text }}
                </el-tag>
              </div>
            </template>
            <span v-else class="text-muted">-</span>
          </template>
        </el-table-column>
        <el-table-column prop="registrar_name" label="注册商" min-width="150">
          <template #default="{ row }">
            <a v-if="safeHref(row.registrar_url)" :href="safeHref(row.registrar_url)" target="_blank" rel="noopener noreferrer" class="provider-link" :title="row.registrar_name">
              <span class="truncate-text">{{ row.registrar_name || '前往控制台' }}</span> <el-icon style="flex-shrink: 0"><Link /></el-icon>
            </a>
            <div v-else-if="row.registrar_name" class="truncate-text" :title="row.registrar_name">{{ row.registrar_name }}</div>
            <span v-else class="text-muted">-</span>
          </template>
        </el-table-column>
        <el-table-column prop="dns_provider_name" label="DNS 托管商" min-width="180">
          <template #default="{ row }">
            <a v-if="safeHref(row.dns_provider_url)" :href="safeHref(row.dns_provider_url)" target="_blank" rel="noopener noreferrer" class="provider-link-container">
              <div class="dns-list">
                <div v-for="dns in (row.dns_provider_name || '前往控制台').split(',').map(s=>s.trim()).filter(Boolean)" :key="dns" class="truncate-text" :title="dns">
                  {{ dns }}
                </div>
              </div>
              <el-icon style="flex-shrink: 0"><Connection /></el-icon>
            </a>
            <template v-else-if="row.dns_provider_name">
              <div class="dns-list">
                <div v-for="dns in row.dns_provider_name.split(',').map(s=>s.trim()).filter(Boolean)" :key="dns" class="truncate-text" :title="dns">
                  {{ dns }}
                </div>
              </div>
            </template>
            <span v-else class="text-muted">-</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="160" align="right" fixed="right">
          <template #default="{ row }">
            <div class="entry-links">
              <el-button circle :icon="Refresh" :loading="refreshingIds.has(row.id)" @click="refresh(row)" title="刷新状态" />
              <el-button circle :icon="EditPen" @click="openEdit(row)" title="编辑" />
              <el-button circle type="danger" :icon="Delete" @click="remove(row)" title="删除" />
            </div>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-dialog v-model="dialogOpen" :title="editingId ? '编辑域名' : '添加域名'" width="600px" class="service-dialog">
      <el-form :model="form" label-width="96px" @submit.prevent>
        <el-form-item label="域名" required>
          <el-input v-model="form.domain_name" placeholder="example.com" />
        </el-form-item>
        <el-form-item label="分类">
          <el-select v-model="form.category" popper-class="homelab-select-popper" allow-create filterable clearable :value-on-clear="''" placeholder="选择或输入新分类" style="width: 100%;">
            <el-option v-for="cat in categoryOptions" :key="cat" :label="cat" :value="cat" />
          </el-select>
        </el-form-item>

        <el-divider>详细信息 (可选)</el-divider>
        <div class="form-tip"><el-icon><InfoFilled /></el-icon> 新增时只需填写域名，系统将自动尝试获取以下信息。</div>

        <el-form-item label="到期时间">
          <el-date-picker v-model="form.expiration_date" type="date" placeholder="选择日期" clearable style="width: 100%;" />
        </el-form-item>

        <el-row :gutter="16">
          <el-col :xs="24" :sm="12">
            <el-form-item label="注册商">
              <el-input v-model="form.registrar_name" placeholder="名称" />
            </el-form-item>
          </el-col>
          <el-col :xs="24" :sm="12">
            <el-form-item label="控制台链接">
              <el-input v-model="form.registrar_url" placeholder="https://..." />
            </el-form-item>
          </el-col>
        </el-row>

        <el-row :gutter="16">
          <el-col :xs="24" :sm="12">
            <el-form-item label="DNS 服务">
              <el-input v-model="form.dns_provider_name" placeholder="名称" />
            </el-form-item>
          </el-col>
          <el-col :xs="24" :sm="12">
            <el-form-item label="控制台链接">
              <el-input v-model="form.dns_provider_url" placeholder="https://..." />
            </el-form-item>
          </el-col>
        </el-row>

        <el-form-item label="备注">
          <el-input v-model="form.notes" type="textarea" :rows="2" placeholder="相关备注..." />
        </el-form-item>

        <el-form-item label="自动更新">
          <el-switch v-model="form.auto_update" :active-value="1" :inactive-value="0" />
          <span class="auto-update-tip">每天自动拉取 WHOIS 信息</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogOpen = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="dictDialogOpen" title="自动匹配字典" width="700px" class="service-dialog">
      <div class="form-tip" style="margin-bottom: 20px;"><el-icon><InfoFilled /></el-icon> 自动匹配时，只要 WHOIS 中的名字包含了下面配置的任一关键字（逗号分隔），就会自动填入对应的控制台链接。</div>

      <el-divider>注册商 (Registrar)</el-divider>
      <div v-for="(item, i) in dictForm.registrars" :key="'reg'+i" class="dict-rule-row">
        <el-input v-model="item.keywords" placeholder="关键字（逗号分隔）" class="dict-kw-input" />
        <el-input v-model="item.url" placeholder="控制台链接" class="dict-url-input" />
        <el-button type="danger" :icon="Delete" @click="dictForm.registrars.splice(i, 1)" plain />
      </div>
      <el-button type="primary" :icon="Plus" plain @click="dictForm.registrars.push({keywords: '', url: ''})" size="small">添加注册商规则</el-button>

      <el-divider style="margin-top: 30px;">DNS 托管商</el-divider>
      <div v-for="(item, i) in dictForm.dnsProviders" :key="'dns'+i" class="dict-rule-row">
        <el-input v-model="item.keywords" placeholder="关键字（逗号分隔）" class="dict-kw-input" />
        <el-input v-model="item.url" placeholder="控制台链接" class="dict-url-input" />
        <el-button type="danger" :icon="Delete" @click="dictForm.dnsProviders.splice(i, 1)" plain />
      </div>
      <el-button type="primary" :icon="Plus" plain @click="dictForm.dnsProviders.push({keywords: '', url: ''})" size="small">添加 DNS 规则</el-button>

      <template #footer>
        <el-button @click="dictDialogOpen = false">取消</el-button>
        <el-button type="primary" :loading="dictSaving" @click="saveDict">保存设置</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="categoryDialogOpen" title="分类管理" width="400px" class="service-dialog">
      <div v-if="!categoryOptions.length" class="text-muted" style="text-align: center; padding: 20px;">暂无分类</div>
      <div v-for="cat in categoryOptions" :key="cat" class="category-manage-row">
        <span>{{ cat }}</span>
        <div class="entry-links" style="display: flex; gap: 10px;">
          <el-button circle :icon="EditPen" @click="promptRenameCategory(cat)" title="重命名" size="small" />
          <el-button circle type="danger" :icon="Delete" @click="promptDeleteCategory(cat)" title="删除" size="small" />
        </div>
      </div>
      <template #footer>
        <el-button @click="categoryDialogOpen = false">关闭</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.page-container {
  padding: 0;
  margin: 0 auto;
}
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  gap: 16px;
  margin-bottom: 24px;
}
.header-content h1 {
  margin: 0;
  font-size: 28px;
  font-weight: 700;
  letter-spacing: -0.5px;
  color: #e7edf5;
}
.subtitle {
  margin: 8px 0 0;
  font-size: 13px;
  color: #7f8d9d;
}
.header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.domains-content {
  background: #111a23;
  border: 1px solid #202d3a;
  border-radius: 8px;
  overflow: hidden;
}
.drag-handle {
  cursor: grab;
  color: #8392a3;
}
.drag-handle.disabled {
  cursor: not-allowed;
  opacity: 0.35;
}
.text-muted {
  color: #748395;
}
.entry-links {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.provider-link {
  color: var(--homelab-primary);
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
}
.provider-link:hover {
  text-decoration: underline;
}
.provider-link-container {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--homelab-primary);
  text-decoration: none;
  overflow: hidden;
}
.provider-link-container:hover {
  text-decoration: underline;
}
.dns-list {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  flex: 1;
}
.truncate-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  width: 100%;
  display: block;
}
.form-tip {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #8b9bad;
  margin-bottom: 20px;
  background: #0d151d;
  border: 1px solid #202d38;
  padding: 10px 15px;
  border-radius: 6px;
  line-height: 1.5;
}
.auto-update-tip {
  margin-left: 10px;
  color: #7f8d9d;
  font-size: 12px;
}
.dict-rule-row {
  display: flex;
  gap: 10px;
  margin-bottom: 10px;
  align-items: center;
}
.dict-kw-input {
  flex: 1;
}
.dict-url-input {
  flex: 2;
}
.category-manage-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px;
  border-bottom: 1px solid #202d38;
}

:global(.app-shell.light) .header-content h1 {
  color: #1f2933;
}
:global(.app-shell.light) .subtitle,
:global(.app-shell.light) .text-muted,
:global(.app-shell.light) .auto-update-tip {
  color: #71818f;
}
:global(.app-shell.light) .domains-content {
  background: #ffffff;
  border-color: #dfe6ec;
}
:global(.app-shell.light) .form-tip {
  background: #f4f7f9;
  border-color: #dfe6ec;
  color: #526573;
}
:global(.app-shell.light) .category-manage-row {
  border-bottom-color: #e5ebef;
}

@media (max-width: 768px) {
  .page-header {
    flex-direction: column;
    align-items: flex-start;
    gap: 16px;
  }
  .header-content h1 {
    font-size: 23px;
  }
  .header-actions {
    width: 100%;
    flex-wrap: wrap;
    gap: 8px;
  }
  .header-actions > * {
    margin: 0 !important;
  }
  .header-actions .el-input,
  .header-actions .el-select {
    width: 100% !important;
  }
  .header-actions .el-button {
    flex: 1;
    min-width: calc(33.33% - 8px);
    margin-left: 0 !important;
    padding: 8px 12px;
  }
  .dict-rule-row {
    flex-wrap: wrap;
  }
  .dict-kw-input,
  .dict-url-input {
    flex: 1 1 100%;
  }
}
</style>
