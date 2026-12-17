/* A cosmetic voxel cavern in Unity world space. The lane and its colliders
 * remain Unity's; the ceiling, rock, glowstone and lava are depth-tested scenery. */
(function () {
    'use strict';
    var STEP = 42, cache = Object.create(null), resource = null, chunks = 0, draws = 0;
    var VS = 'attribute vec3 aPos; attribute vec2 aFace; uniform mat4 uVP; varying vec3 vPos; varying vec2 vFace; void main(){vPos=aPos;vFace=aFace;gl_Position=uVP*vec4(aPos,1.);}';
    var FS = [
        'precision highp float; varying vec3 vPos; varying vec2 vFace; uniform float uTime; uniform float uTag;',
        'float hash(vec3 p){p=fract(p*vec3(.1031,.11369,.13787));p+=dot(p,p.yzx+19.19);return fract((p.x+p.y)*p.z);}',
        'void main(){',
        ' vec3 p=vPos; vec3 cell=floor(p*3.+.005);',
        ' float h=hash(cell), coarse=hash(floor(cell/3.)), patch=hash(floor(cell/9.));',
        ' vec3 col;',
        ' if(vFace.y>1.5){ float vein=step(.55,h*.35+coarse*.65); col=mix(vec3(.47,.24,.065),vec3(1.,.73,.31),vein*.74+h*.26); }',
        ' else if(vFace.y>.5){',
        '  vec3 q=floor(vec3(p.x+uTime*.46,0.,p.z+uTime*.23)*2.);',
        '  float f=hash(q)*.42+hash(floor(q/3.))*.35+hash(floor(q/6.))*.23;',
        '  float veins=1.-smoothstep(.032,.16,abs(f-.57));',
        '  col=mix(vec3(.66,.13,.018),vec3(1.,.73,.12),max(veins*.79,f*.55));',
        ' } else {',
        '  float tone=(h*.23+coarse*.34+patch*.43)*vFace.x;',
        '  col=mix(vec3(.12,.029,.036),vec3(.63,.232,.207),tone);',
        ' }',
        ' gl_FragColor=vec4(mix(col,vec3(col.rg,vFace.y>.5?.96:.79),uTag),1.);',
        '}'
    ].join('\n');
    var faces = [
        [0,4,6,2,.63], [1,3,7,5,.71], [0,1,5,4,.53], [2,6,7,3,1], [0,2,3,1,.71], [4,5,7,6,.85]
    ];
    var order = [0,1,2,0,2,3];
    function box(a, x, y, z, w, h, d, kind) {
        for (var f=0; f<6; f++) for (var j=0;j<6;j++) {
            var i=faces[f][order[j]];
            a.push(x+(i&1?w:0), y+(i&2?h:0), z+(i&4?d:0), faces[f][4], kind);
        }
    }
    function build(k, lane) {
        var a=[], z=k*STEP, s=(Math.imul(k,76963)^Math.imul(lane,22757)^21521)>>>0;
        function rand(){s=(Math.imul(s,1664525)+1013904223)>>>0;return s/4294967296;}
        for(var row=0;row<7;row++) {
            var dz=z+row*6, y=-dz;
            for(var dir=-1;dir<=1;dir+=2) {
                // Separate stepped lava basins; their top faces lie well below the road.
                var bank=lane+(dir<0?-64:10), poolY=y-33-Math.floor(rand()*4)*2;
                box(a,bank-3,poolY-5,dz,54,5,6,0);
                if ((row+k+20)%7!==0) box(a,bank+2,poolY+.03,dz+.035,49,.18,5.93,1);
                for(var j=0;j<5;j++) {
                    var x=lane+dir*(29+j*8)-(dir<0?8:0), bottom=poolY-2;
                    var t=7+Math.floor(rand()*7)*3+(j>1?7:0);
                    box(a,x,bottom,dz,7.98,t,6,0);
                    if (rand()>.31) box(a,x+2,bottom+t,dz+(j%2)*2,4,2+Math.floor(rand()*4)*2,4,0);
                }
                var side=lane+dir*(23+Math.floor(rand()*4)*3)-(dir<0?12:0);
                box(a,side,y+6,dz,12,39,6,0);
                box(a,side+(dir<0?3:-4),y+15,dz,12,21,6,0);
                if(rand()>.67) box(a,side+(dir<0?12:-2),y+15,dz+2,2.2,2.2,2.2,2);
            }
            // Gaps in the staggered overhang reveal the red sky through the roof.
            if(row!==2 && (k+row)%5!==0) {
                var roofY=y+22+Math.floor(rand()*3)*3;
                box(a,lane-25,roofY,dz,50,8,6,0);
                box(a,lane-23+Math.floor(rand()*10)*3,roofY-4,dz+2,8,4,4,0);
            }
        }
        return new Float32Array(a);
    }
    function shader(g, gl, type, src) {
        var sh=g.createShader(type); g.shaderSource(sh,src); g.compileShader(sh);
        if(!g.getShaderParameter(sh,gl.COMPILE_STATUS)){var err=g.getShaderInfoLog(sh);g.deleteShader(sh);throw Error(err);}
        return sh;
    }
    function init(h) {
        var g=h.g, gl=h.gl, prog=g.createProgram();
        var vs=shader(g,gl,gl.VERTEX_SHADER,VS), fs=shader(g,gl,gl.FRAGMENT_SHADER,FS);
        g.attachShader(prog,vs);g.attachShader(prog,fs);g.bindAttribLocation(prog,0,'aPos');g.bindAttribLocation(prog,1,'aFace');g.linkProgram(prog);
        g.deleteShader(vs);g.deleteShader(fs);
        if(!g.getProgramParameter(prog,gl.LINK_STATUS)) throw Error(g.getProgramInfoLog(prog));
        var r={gl:gl,prog:prog,vp:g.getUniformLocation(prog,'uVP'),time:g.getUniformLocation(prog,'uTime'),tag:g.getUniformLocation(prog,'uTag'),buf:g.createBuffer(),key:''};
        r.vao=h.vaoMode==='gl2'?g.createVertexArray():h.vaoMode==='oes'?h.vaoExt.createVertexArrayOES():null;
        gl.canvas.addEventListener('webglcontextlost',function(){resource=null;},{once:true});
        return r;
    }
    function onScene(h) {
        chunks=0;
        if(!window.SlopeMod || !SlopeMod.netherScene()) return;
        var ball=SlopeMod.track().pos || (window.SlopeCoins && SlopeCoins.ballPos()) || [5,10.5,-4];
        var vp=h.vp && Math.abs(h.vp[11])+Math.abs(h.vp[7])>.01 ? h.vp : window.SlopeCoins && SlopeCoins.camera();
        if(!vp) return;
        var gl=h.gl,g=h.g,r=resource;
        if(!r || r.gl!==gl) r=resource=init(h);
        var k=Math.floor(ball[2]/STEP), band=Math.round((ball[0]-5)/36)*36+5;
        var key=k+':'+band, dm=g.getParameter(gl.DEPTH_WRITEMASK),df=g.getParameter(gl.DEPTH_FUNC);
        var old1=null;
        if(!r.vao) old1=[g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_SIZE),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_TYPE),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_NORMALIZED),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_STRIDE),g.getVertexAttribOffset(1,gl.VERTEX_ATTRIB_ARRAY_POINTER)];
        try {
            if(r.vao){if(h.vaoMode==='gl2')g.bindVertexArray(r.vao);else h.vaoExt.bindVertexArrayOES(r.vao);}
            g.bindBuffer(gl.ARRAY_BUFFER,r.buf);
            if(r.key!==key){
                var arrays=[],total=0,fresh=Object.create(null);
                for(var p=k-2;p<=k+6;p++) {
                    var id=p+':'+band, data=cache[id] || build(p,band);fresh[id]=data;arrays.push(data);total+=data.length;
                }
                cache=fresh;
                var batch=new Float32Array(total),at=0;
                arrays.forEach(function(data){batch.set(data,at);at+=data.length;});
                g.bufferData(gl.ARRAY_BUFFER,batch,gl.STATIC_DRAW);r.key=key;r.count=total/5;
            }
            g.useProgram(r.prog);g.uniformMatrix4fv(r.vp,false,vp);g.uniform1f(r.time,performance.now()/1000);g.uniform1f(r.tag,1);
            g.enableVertexAttribArray(0);g.vertexAttribPointer(0,3,gl.FLOAT,false,20,0);
            g.enableVertexAttribArray(1);g.vertexAttribPointer(1,2,gl.FLOAT,false,20,12);
            g.enable(gl.DEPTH_TEST);g.depthFunc(gl.LEQUAL);g.depthMask(true);g.disable(gl.CULL_FACE);g.disable(gl.BLEND);g.disable(gl.SCISSOR_TEST);g.disable(gl.STENCIL_TEST);g.colorMask(true,true,true,true);
            g.drawArrays(gl.TRIANGLES,0,r.count); chunks=9; draws++;
        } finally {
            g.depthFunc(df);g.depthMask(dm);
            if(old1 && old1[0]){g.bindBuffer(gl.ARRAY_BUFFER,old1[0]);g.vertexAttribPointer(1,old1[1],old1[2],old1[3],old1[4],old1[5]);}
        }
    }
    if(window.SlopeShaders) SlopeShaders.onScene(onScene);
    window.SlopeNether={stats:function(){return {chunks:chunks,draws:draws};}};
})();
