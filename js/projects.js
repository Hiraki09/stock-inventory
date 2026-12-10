/* =====================================================================
   js/projects.js — โปรเจกต์ และการเบิกอุปกรณ์เข้าโปรเจกต์

   projects.html              รายการโปรเจกต์
   projects.html?id=1         อุปกรณ์ในโปรเจกต์ พร้อมรูป
   projects.html?id=1&add=1   เลือกอุปกรณ์จากคลัง แล้วยืนยันเบิกครั้งเดียว
   ===================================================================== */
const params = new URLSearchParams(window.location.search);
const projectId = /^\d+$/.test(params.get('id') || '') ? params.get('id') : null;
const isAdding = projectId !== null && params.get('add') === '1';
const MAX_RESULTS = 60;

const el = id => document.getElementById(id);
const number = value => value.toLocaleString('en-US');

let projects = [];
let project = null;
let items = [];             // อุปกรณ์ในโปรเจกต์
let catalog = [];           // อุปกรณ์ในคลัง
let cart = {};              // { รหัสสินค้า: จำนวน } ที่กำลังจะเบิก
let returning = null;
let saving = false;

/* ================= ฟังก์ชันกลาง ================= */
async function request(method, url, body) {
    const response = await fetch(url, {
        method,
        cache: 'no-store',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined
    });
    return response.json();
}

function formatDate(text) {
    const date = new Date(String(text).slice(0, 10) + 'T00:00:00');
    if (isNaN(date)) return text || '-';
    const locale = localStorage.getItem('appLang') === 'th' ? 'th-TH' : 'en-GB';
    return date.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
}

const filled = values => values.filter(value => value && value !== '-');
const itemName = item => filled([item.cost, item.durability]).join(' · ') || item.product_id;

/* ตัวต้านทานใช้ภาพวาดจากค่าเสมอ (js/resistor-bands.js) ที่เหลือใช้รูปที่แอดมินใส่ไว้ */
function photoHtml(item) {
    const drawing = drawResistor({
        type: item.type, footprint: item.footprint, deviceType: item.device_type, cost: item.cost, durability: item.durability
    });
    if (drawing) return `<div class="photo empty">${drawing.picture}</div>`;
    if (item.has_image) {
        return `<div class="photo"><img loading="lazy" alt="" src="/api/product-image?id=${encodeURIComponent(item.product_id)}"></div>`;
    }
    return '<div class="photo empty"><span>No photo yet</span></div>';
}

function showMessage(text, isError) {
    el('pageMessage').textContent = text;
    el('pageMessage').classList.toggle('error', Boolean(isError));
}

function showFailure(message) {
    el('view').innerHTML = `<div class="panel blank"><p>${escapeHtml(message)}</p></div>`;
}

/* ข้อความที่ต้องแสดงหลังเปลี่ยนหน้า */
function goWithMessage(url, message) {
    sessionStorage.setItem('projectMessage', message);
    window.location.href = url;
}

/* ================= 1. รายการโปรเจกต์ ================= */
async function showList() {
    el('pageSub').textContent = 'Parts taken for each job';
    el('headerButtons').innerHTML = '<button type="button" class="btn" onclick="openProjectDialog()">＋ New project</button>';

    const result = await request('GET', '/api/projects');
    if (!result.success) return showFailure(result.message);
    projects = result.data;
    el('view').innerHTML = `
        <input type="search" id="projectSearch" class="form-control search-box" placeholder="Search project, owner or part..." oninput="renderList()">
        <div id="projectGrid"></div>`;
    renderList();
    if (params.get('new') === '1') openProjectDialog();
}

function renderList() {
    const query = el('projectSearch').value.toLowerCase().trim();
    const shown = projects.filter(p => [p.name, p.description, p.owner]
        .concat(p.items.map(item => `${item.product_id} ${item.cost}`))
        .some(text => String(text || '').toLowerCase().includes(query)));

    if (shown.length === 0) {
        el('projectGrid').innerHTML = `<div class="panel blank"><p>${projects.length
            ? 'No projects found' : 'No projects yet. Create one, then add the parts you use'}</p></div>`;
        return;
    }

    el('projectGrid').innerHTML = `<div class="grid">${shown.map(p => `
        <a class="panel project-card" href="projects.html?id=${p.id}">
            ${p.items.length
                ? `<div class="thumbs">${p.items.slice(0, 3).map(photoHtml).join('')}</div>`
                : '<div class="thumbs none"><span>No parts yet</span></div>'}
            <div class="card-body">
                <div class="card-name" translate="no">${escapeHtml(p.name)}</div>
                <div class="card-meta">${countHtml(p.items)}</div>
                <div class="card-foot"><span translate="no">${escapeHtml(p.owner)}</span><span translate="no">${escapeHtml(formatDate(p.created_at))}</span></div>
            </div>
        </a>`).join('')}</div>`;
}

function countHtml(list) {
    const using = list.filter(item => item.using > 0);
    return `<b>${number(using.length)}</b> <span>items</span> · <b>${number(using.reduce((sum, item) => sum + item.using, 0))}</b> <span>pcs</span>`;
}

/* ================= สร้าง / แก้ไข / ลบโปรเจกต์ ================= */
function openProjectDialog() {
    el('projectDialogTitle').textContent = project ? 'Edit project' : 'New project';
    el('projectName').value = project ? project.name : '';
    el('projectDescription').value = project ? project.description : '';
    el('projectError').textContent = '';
    el('projectDialog').showModal();
}

async function saveProject(event) {
    event.preventDefault();
    const body = { name: el('projectName').value, description: el('projectDescription').value };
    el('projectSave').disabled = true;
    try {
        const result = await request(project ? 'PUT' : 'POST', project ? `/api/projects/${project.id}` : '/api/projects', body);
        if (!result.success) {
            el('projectError').textContent = result.message;
        } else if (project) {
            el('projectDialog').close();
            await showProject();
        } else {
            /* สร้างเสร็จแล้วไปเลือกอุปกรณ์ต่อเลย */
            window.location.href = `projects.html?id=${result.id}&add=1`;
        }
    } catch (error) {
        console.error(error);
        el('projectError').textContent = 'Cannot connect to server';
    } finally {
        el('projectSave').disabled = false;
    }
}

async function deleteProject() {
    if (!confirm(`Delete project ${project.name}?`)) return;
    try {
        const result = await request('DELETE', `/api/projects/${project.id}`);
        if (result.success) goWithMessage('projects.html', 'Project deleted');
        else showMessage(result.message, true);
    } catch (error) {
        console.error(error);
        showMessage('Cannot connect to server', true);
    }
}

/* ================= 2. ข้างในโปรเจกต์ ================= */
async function loadProject() {
    const result = await request('GET', `/api/projects/${projectId}`);
    if (!result.success) {
        showFailure(result.message);
        return false;
    }
    project = result.project;
    items = result.items;
    return true;
}

function setBackLink(href, text) {
    el('backLink').href = href;
    el('backLink').innerHTML = `‹ <span>${text}</span>`;
    el('backLink').hidden = false;
}

function showProjectTitle(node, text) {
    el(node).textContent = text;
    el(node).setAttribute('translate', 'no');
}

async function showProject() {
    setBackLink('projects.html', 'All projects');
    if (!await loadProject()) return;

    showProjectTitle('pageTitle', project.name);
    showProjectTitle('pageSub', project.description);
    el('headerButtons').innerHTML =
        (project.canEdit ? `<a class="btn" href="projects.html?id=${project.id}&add=1">＋ Add parts</a>` : '') +
        (items.length ? `<a class="export-btn" href="/api/projects/${project.id}/export">Export Excel</a>` : '');

    el('view').innerHTML = `
        <div class="panel summary">
            <span><span>Owner</span> <b translate="no">${escapeHtml(project.owner)}</b></span>
            <span><span>Created</span> <b translate="no">${escapeHtml(formatDate(project.created_at))}</b></span>
            <span><span>In use</span> ${countHtml(items)}</span>
            ${project.canEdit ? `<span class="summary-actions">
                <button type="button" class="text-btn" onclick="openProjectDialog()">Edit project</button>
                ${items.some(item => item.using > 0) ? '' : '<button type="button" class="text-btn danger" onclick="deleteProject()">Delete project</button>'}
            </span>` : ''}
        </div>
        ${items.length ? `<div class="grid">${items.map(partCardHtml).join('')}</div>`
            : '<div class="panel blank"><p>No parts yet</p></div>'}`;
}

function partCardHtml(item, index) {
    const kind = filled([item.type, item.device_type]).join(' · ');
    return `
        <div class="panel part-card${item.using > 0 ? '' : ' done'}">
            ${photoHtml(item)}
            <div class="card-body">
                <div class="card-name" translate="no">${escapeHtml(itemName(item))}</div>
                <div class="card-id" translate="no">${escapeHtml(item.product_id)}</div>
                ${item.in_stock_list ? `
                    <div class="card-meta" translate="no">${escapeHtml(kind)}</div>
                    <div class="card-meta"><span>Drawer</span> <b class="drawer-code" translate="no">${escapeHtml(item.location || '-')}</b> · <span>Left in stock</span> ${number(item.stock)}</div>`
                    : '<div class="card-meta"><span>Removed from inventory</span></div>'}
                ${item.notes ? `<div class="card-meta" translate="no">${escapeHtml(item.notes)}</div>` : ''}
                <div class="card-foot">
                    ${item.using > 0
                        ? `<span class="using"><b>${number(item.using)}</b> <span>pcs</span></span>` : '<span>All returned</span>'}
                    ${item.using > 0 && item.returned > 0 ? `<span><span>Returned</span> ${number(item.returned)}</span>` : ''}
                    ${item.using > 0 && project.canEdit && item.in_stock_list
                        ? `<button type="button" class="btn plain small" onclick="openReturn(${index})">Return</button>` : ''}
                </div>
            </div>
        </div>`;
}

/* ---------- คืนของ ---------- */
function openReturn(index) {
    returning = items[index];
    el('returnId').textContent = returning.product_id;
    el('returnAmount').max = returning.using;
    el('returnAmount').value = returning.using;
    el('returnLimit').textContent = number(returning.using);
    el('returnError').textContent = '';
    el('returnDialog').showModal();
}

async function submitReturn(event) {
    event.preventDefault();
    el('returnSave').disabled = true;
    el('returnError').textContent = '';
    try {
        const result = await request('POST', `/api/projects/${project.id}/return`,
            { id: returning.product_id, quantity: Number(el('returnAmount').value) });
        if (result.success) {
            el('returnDialog').close();
            showMessage(result.message);
            await showProject();
        } else {
            el('returnError').textContent = result.message;
        }
    } catch (error) {
        console.error(error);
        el('returnError').textContent = 'Cannot connect to server. Reload the page before trying again';
    } finally {
        el('returnSave').disabled = false;
    }
}

/* ================= 3. เลือกอุปกรณ์ ================= */
const cartKey = () => 'projectCart:' + projectId;

function saveCart() {
    sessionStorage.setItem(cartKey(), JSON.stringify(cart));     // กด F5 แล้วรายการไม่หาย
}

async function showAdd() {
    setBackLink(`projects.html?id=${projectId}`, 'Back to project');
    if (!await loadProject()) return;
    if (!project.canEdit) return showFailure('Only the project owner or an admin can add parts');

    el('pageTitle').textContent = 'Add parts';
    showProjectTitle('pageSub', project.name);
    if (!await loadCatalog()) return;

    el('view').innerHTML = `
        <div class="add-layout">
            <div class="panel">
                <h3>Choose from stock</h3>
                <input type="search" id="partSearch" class="form-control" placeholder="Search parts..." oninput="renderCatalog()">
                <div class="part-list" id="catalogList"></div>
            </div>
            <div class="panel cart" id="cartPanel">
                <h3><span>To withdraw</span> <span id="cartCount"></span></h3>
                <div id="cartList"></div>
                <button type="button" class="btn wide" id="confirmCart" onclick="confirmCart()">Confirm withdrawal</button>
                <p class="cart-hint">Stock is reduced only after you confirm</p>
            </div>
        </div>
        <button type="button" class="btn cart-jump" id="cartJump" onclick="el('cartPanel').scrollIntoView({ block: 'start' })" hidden>
            <span>View chosen parts</span>&nbsp;<span id="jumpCount"></span>
        </button>`;

    /* จอเล็ก: ปุ่มลัดไปรายการที่เลือก ซ่อนเมื่อเห็นรายการอยู่แล้ว */
    new IntersectionObserver(entries => {
        el('cartJump').classList.toggle('in-view', entries[0].isIntersecting);
    }).observe(el('confirmCart'));
    try {
        cart = JSON.parse(sessionStorage.getItem(cartKey())) || {};
    } catch (error) {
        cart = {};
    }
    renderCatalog();
    renderCart();
}

async function loadCatalog() {
    const result = await request('GET', '/api/project-catalog');
    if (!result.success) {
        showFailure(result.message);
        return false;
    }
    catalog = result.data;
    return true;
}

function renderCatalog() {
    const words = el('partSearch').value.toLowerCase().split(/\s+/).filter(Boolean);
    const found = catalog.map((item, index) => ({ item, index })).filter(({ item }) => {
        const text = [item.product_id, item.type, item.footprint, item.device_type, item.cost, item.durability, item.location].join(' ').toLowerCase();
        return words.every(word => text.includes(word));
    });

    el('catalogList').innerHTML = found.slice(0, MAX_RESULTS).map(({ item, index }) => `
        <div class="part-row">
            ${photoHtml(item)}
            <div>
                <div class="row-name" translate="no">${escapeHtml(itemName(item))}</div>
                <div class="card-id" translate="no">${escapeHtml(item.product_id)}</div>
                <div class="card-meta"><span>Drawer</span> <b class="drawer-code" translate="no">${escapeHtml(item.location || '-')}</b> · <span>Left</span> ${number(item.stock)}</div>
            </div>
            ${item.stock < 1 ? '<span class="sold-out">Out of stock</span>'
                : item.product_id in cart ? '<span class="chosen">Added</span>'
                : `<button type="button" class="btn plain small" onclick="addToCart(${index})">Add</button>`}
        </div>`).join('') + (found.length > MAX_RESULTS ? '<p class="cart-hint">Type more to narrow the list</p>'
            : found.length === 0 ? '<p class="cart-hint">No items found</p>' : '');
}

function addToCart(index) {
    cart[catalog[index].product_id] = 1;
    changedCart();
}

function setCart(id, amount) {
    if (amount < 1) delete cart[id]; else cart[id] = amount;
    changedCart();
}

function changedCart() {
    saveCart();
    renderCatalog();
    renderCart();
}

const cartProblem = (item, amount) => !item || !Number.isInteger(amount) || amount < 1 || amount > item.stock;

function renderCart() {
    const ids = Object.keys(cart);
    el('cartList').innerHTML = ids.map((id, index) => {
        const item = catalog.find(row => row.product_id === id);
        const amount = cart[id];
        return `
            <div class="part-row">
                ${item ? photoHtml(item) : '<div class="photo empty"></div>'}
                <div>
                    <div class="row-name" translate="no">${escapeHtml(item ? itemName(item) : id)}</div>
                    <div class="card-meta" id="cartNote${index}"></div>
                </div>
                <div class="stepper">
                    <button type="button" data-step="-1" data-index="${index}" aria-label="Decrease">−</button>
                    <input type="number" min="1" step="1" inputmode="numeric" data-index="${index}" value="${escapeHtml(amount)}" aria-label="Quantity">
                    <button type="button" data-step="1" data-index="${index}" aria-label="Increase">+</button>
                </div>
            </div>`;
    }).join('') || '<p class="cart-hint">Choose parts from the list</p>';

    el('cartList').querySelectorAll('button[data-step]').forEach(button => {
        const id = ids[button.dataset.index];
        button.onclick = () => setCart(id, (Number(cart[id]) || 0) + Number(button.dataset.step));
    });
    el('cartList').querySelectorAll('input').forEach(input => {
        input.oninput = () => {
            cart[ids[input.dataset.index]] = Number(input.value);
            saveCart();
            updateCart();
        };
    });
    updateCart();
}

function updateCart() {
    const ids = Object.keys(cart);
    let problems = 0;
    ids.forEach((id, index) => {
        const item = catalog.find(row => row.product_id === id);
        const bad = cartProblem(item, cart[id]);
        if (bad) problems++;
        const note = el('cartNote' + index);
        note.classList.toggle('error', bad);
        note.innerHTML = !item ? '<span>Removed from inventory</span>'
            : !bad ? `${number(item.stock)} → ${number(item.stock - cart[id])}`
            : cart[id] > item.stock ? `<span>Not enough. Left</span> ${number(item.stock)}` : '<span>Enter a whole number of 1 or more</span>';
    });
    el('cartCount').textContent = ids.length ? `(${ids.length})` : '';
    el('jumpCount').textContent = `(${ids.length})`;
    el('cartJump').hidden = ids.length === 0;
    el('confirmCart').disabled = saving || ids.length === 0 || problems > 0;
}

async function confirmCart() {
    if (saving) return;
    saving = true;
    updateCart();
    showMessage('');
    try {
        const result = await request('POST', `/api/projects/${projectId}/withdraw`,
            { items: Object.keys(cart).map(id => ({ id, quantity: cart[id] })) });
        if (result.success) {
            sessionStorage.removeItem(cartKey());
            goWithMessage(`projects.html?id=${projectId}`, result.message);
            return;
        }
        showMessage(result.message, true);
        if (result.shortages) await loadCatalog();      // แสดงยอดล่าสุดในคลัง
    } catch (error) {
        console.error(error);
        showMessage('Cannot connect to server. Check the project before trying again', true);
    }
    saving = false;
    renderCatalog();
    renderCart();
}

/* ================= เริ่มทำงาน ================= */
(async function start() {
    showMessage(sessionStorage.getItem('projectMessage') || '');
    sessionStorage.removeItem('projectMessage');
    try {
        await (isAdding ? showAdd() : projectId ? showProject() : showList());
    } catch (error) {
        console.error(error);
        showFailure('Failed to load data from Database');
    }
})();
