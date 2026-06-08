#include <cuda_runtime.h>
#include <device_launch_parameters.h>
#include <stdio.h>
#include <math.h>

typedef void (*ProgressCallback)(int iter, double residual, void* user_data);

#define CUDA_CHECK(val) { \
    cudaError_t err = (val); \
    if (err != cudaSuccess) { \
        fprintf(stderr, "CUDA error at %s:%d: %s\n", __FILE__, __LINE__, cudaGetErrorString(err)); \
        status = -((int)err); \
        goto cleanup; \
    } \
}

__global__ void spmv_csr_kernel(int n, const int* row_ptr, const int* col_idx, const double* vals, const double* x, double* y) {
    int row = blockIdx.x * blockDim.x + threadIdx.x;
    if (row < n) {
        double sum = 0.0;
        int row_start = row_ptr[row];
        int row_end = row_ptr[row + 1];
        for (int i = row_start; i < row_end; ++i) {
            sum += vals[i] * x[col_idx[i]];
        }
        y[row] = sum;
    }
}

__global__ void init_r_kernel(int n, double* r, const double* b, const double* ap) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        r[idx] = b[idx] - ap[idx];
    }
}

__global__ void precond_kernel(int n, double* z, const double* r, const double* minv) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        z[idx] = minv ? (minv[idx] * r[idx]) : r[idx];
    }
}

__global__ void axpy2_kernel(int n, double* x, double* r, const double* p, const double* ap, double alpha) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        x[idx] += alpha * p[idx];
        r[idx] -= alpha * ap[idx];
    }
}

__global__ void pupdate_kernel(int n, double* p, const double* z, double beta) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        p[idx] = z[idx] + beta * p[idx];
    }
}

__global__ void dot_kernel(int n, const double* a, const double* b, double* out_val) {
    extern __shared__ double sdata[];
    unsigned int tid = threadIdx.x;
    unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
    
    double sum = 0.0;
    if (i < n) {
        sum = a[i] * b[i];
    }
    sdata[tid] = sum;
    __syncthreads();
    
    for (unsigned int s = blockDim.x / 2; s > 0; s >>= 1) {
        if (tid < s) {
            sdata[tid] += sdata[tid + s];
        }
        __syncthreads();
    }
    
    if (tid == 0) {
        atomicAdd(out_val, sdata[0]);
    }
}

double gpu_dot(int n, const double* d_a, const double* d_b, double* d_temp, double* h_temp) {
    cudaMemset(d_temp, 0, sizeof(double));
    int threadsPerBlock = 256;
    int blocksPerGrid = (n + threadsPerBlock - 1) / threadsPerBlock;
    dot_kernel<<<blocksPerGrid, threadsPerBlock, threadsPerBlock * sizeof(double)>>>(n, d_a, d_b, d_temp);
    cudaMemcpy(h_temp, d_temp, sizeof(double), cudaMemcpyDeviceToHost);
    return *h_temp;
}

extern "C" int check_cuda_available() {
    int device_count = 0;
    cudaError_t err = cudaGetDeviceCount(&device_count);
    if (err == cudaSuccess && device_count > 0) {
        if (cudaSetDevice(0) == cudaSuccess) {
            return 1;
        }
    }
    return 0;
}

extern "C" int solve_pcg_cuda(
    int n,
    int nnz,
    const int* row_ptr,
    const int* col_idx,
    const double* vals,
    const double* b,
    double* x,
    const double* minv,
    int max_iterations,
    double tolerance,
    double* out_residual,
    int* out_iterations,
    ProgressCallback callback,
    void* callback_data
) {
    int status = 0;
    
    int* d_row_ptr = nullptr;
    int* d_col_idx = nullptr;
    double* d_vals = nullptr;
    double* d_b = nullptr;
    double* d_x = nullptr;
    double* d_minv = nullptr;
    
    double* d_r = nullptr;
    double* d_z = nullptr;
    double* d_p = nullptr;
    double* d_ap = nullptr;
    double* d_temp = nullptr;
    
    double h_temp = 0.0;
    double bnorm = 0.0;
    double residual = 0.0;
    double tol = 0.0;
    double rz = 0.0;
    int iter = 0;
    
    // Allocate GPU buffers
    CUDA_CHECK(cudaMalloc(&d_row_ptr, (n + 1) * sizeof(int)));
    CUDA_CHECK(cudaMalloc(&d_col_idx, nnz * sizeof(int)));
    CUDA_CHECK(cudaMalloc(&d_vals, nnz * sizeof(double)));
    CUDA_CHECK(cudaMalloc(&d_b, n * sizeof(double)));
    CUDA_CHECK(cudaMalloc(&d_x, n * sizeof(double)));
    if (minv) {
        CUDA_CHECK(cudaMalloc(&d_minv, n * sizeof(double)));
    }
    
    CUDA_CHECK(cudaMalloc(&d_r, n * sizeof(double)));
    CUDA_CHECK(cudaMalloc(&d_z, n * sizeof(double)));
    CUDA_CHECK(cudaMalloc(&d_p, n * sizeof(double)));
    CUDA_CHECK(cudaMalloc(&d_ap, n * sizeof(double)));
    CUDA_CHECK(cudaMalloc(&d_temp, sizeof(double)));
    
    // Copy host data to GPU
    CUDA_CHECK(cudaMemcpy(d_row_ptr, row_ptr, (n + 1) * sizeof(int), cudaMemcpyHostToDevice));
    CUDA_CHECK(cudaMemcpy(d_col_idx, col_idx, nnz * sizeof(int), cudaMemcpyHostToDevice));
    CUDA_CHECK(cudaMemcpy(d_vals, vals, nnz * sizeof(double), cudaMemcpyHostToDevice));
    CUDA_CHECK(cudaMemcpy(d_b, b, n * sizeof(double), cudaMemcpyHostToDevice));
    CUDA_CHECK(cudaMemcpy(d_x, x, n * sizeof(double), cudaMemcpyHostToDevice));
    if (minv) {
        CUDA_CHECK(cudaMemcpy(d_minv, minv, n * sizeof(double), cudaMemcpyHostToDevice));
    }
    
    int threadsPerBlock = 256;
    int blocksPerGrid = (n + threadsPerBlock - 1) / threadsPerBlock;
    
    // Calculate bnorm = ||b||_2
    bnorm = sqrt(gpu_dot(n, d_b, d_b, d_temp, &h_temp));
    if (n == 0 || bnorm == 0.0) {
        cudaMemset(d_x, 0, n * sizeof(double));
        CUDA_CHECK(cudaMemcpy(x, d_x, n * sizeof(double), cudaMemcpyDeviceToHost));
        *out_residual = 0.0;
        *out_iterations = 0;
        goto cleanup;
    }
    
    // ap = A * x
    spmv_csr_kernel<<<blocksPerGrid, threadsPerBlock>>>(n, d_row_ptr, d_col_idx, d_vals, d_x, d_ap);
    CUDA_CHECK(cudaGetLastError());
    
    // r = b - ap
    init_r_kernel<<<blocksPerGrid, threadsPerBlock>>>(n, d_r, d_b, d_ap);
    CUDA_CHECK(cudaGetLastError());
    
    // residual = ||r||_2
    residual = sqrt(gpu_dot(n, d_r, d_r, d_temp, &h_temp));
    tol = tolerance * bnorm;
    
    if (residual <= tol) {
        *out_residual = residual / bnorm;
        *out_iterations = 0;
        goto cleanup;
    }
    
    // z = M^-1 * r
    precond_kernel<<<blocksPerGrid, threadsPerBlock>>>(n, d_z, d_r, d_minv);
    CUDA_CHECK(cudaGetLastError());
    
    // p = z
    CUDA_CHECK(cudaMemcpy(d_p, d_z, n * sizeof(double), cudaMemcpyDeviceToDevice));
    
    // rz = r . z
    rz = gpu_dot(n, d_r, d_z, d_temp, &h_temp);
    
    for (iter = 0; iter < max_iterations; ++iter) {
        // ap = A * p
        spmv_csr_kernel<<<blocksPerGrid, threadsPerBlock>>>(n, d_row_ptr, d_col_idx, d_vals, d_p, d_ap);
        
        // p_ap = p . ap
        double p_ap = gpu_dot(n, d_p, d_ap, d_temp, &h_temp);
        if (fabs(p_ap) < 1e-300) {
            break;
        }
        
        double alpha = rz / p_ap;
        
        // x = x + alpha * p, r = r - alpha * ap
        axpy2_kernel<<<blocksPerGrid, threadsPerBlock>>>(n, d_x, d_r, d_p, d_ap, alpha);
        
        // residual = ||r||_2
        residual = sqrt(gpu_dot(n, d_r, d_r, d_temp, &h_temp));
        
        if (callback && (iter % 64 == 0)) {
            callback(iter, residual, callback_data);
        }
        
        if (residual <= tol) {
            iter++; // Count this final step
            break;
        }
        
        // z = M^-1 * r
        precond_kernel<<<blocksPerGrid, threadsPerBlock>>>(n, d_z, d_r, d_minv);
        
        // rz_new = r . z
        double rz_new = gpu_dot(n, d_r, d_z, d_temp, &h_temp);
        double beta = rz_new / rz;
        
        // p = z + beta * p
        pupdate_kernel<<<blocksPerGrid, threadsPerBlock>>>(n, d_p, d_z, beta);
        
        rz = rz_new;
    }
    
    // Copy solution back to host
    CUDA_CHECK(cudaMemcpy(x, d_x, n * sizeof(double), cudaMemcpyDeviceToHost));
    
    *out_residual = residual / bnorm;
    *out_iterations = iter;
    
    // Make a final progress call if callback is registered
    if (callback) {
        callback(iter, residual, callback_data);
    }
    
cleanup:
    if (d_row_ptr) cudaFree(d_row_ptr);
    if (d_col_idx) cudaFree(d_col_idx);
    if (d_vals) cudaFree(d_vals);
    if (d_b) cudaFree(d_b);
    if (d_x) cudaFree(d_x);
    if (d_minv) cudaFree(d_minv);
    if (d_r) cudaFree(d_r);
    if (d_z) cudaFree(d_z);
    if (d_p) cudaFree(d_p);
    if (d_ap) cudaFree(d_ap);
    if (d_temp) cudaFree(d_temp);
    
    return status;
}
